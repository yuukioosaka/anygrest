/**
 * Response overrides set from inside the database: `db-pre-request` (or any
 * other routine running in the request's transaction) can write
 *
 * ```sql
 * perform set_config('response.headers', '[{"Cache-Control": "no-cache"}]', true);
 * perform set_config('response.status', '401', true);
 * ```
 *
 * and PostgREST applies them to the response (`Response.hs:241-258`
 * `overrideStatusHeaders`). The header value is a JSON **array of objects**,
 * like `[{"Cache-Control": "no-cache"}]` (not the `Name: Value` lines of
 * nginx). Each object holds a single header name and its string value; any
 * other document is `500 PGRST111`, and a status that is not an integer is
 * `500 PGRST112`.
 *
 * A document with an invalid header name (RFC 9110 token: `tchar`s only), a
 * value with a control character (CR, LF, NUL, DEL, C1) or a header that
 * changes how the HTTP layer frames or handles the response is refused with
 * `500 PGRST111` before any `Headers.append` runs, so a bad GUC cannot raise
 * an undici `TypeError` (which would surface as an opaque server failure) and
 * cannot inject hop-by-hop or routing headers: `content-length`,
 * `transfer-encoding`, `connection`, `keep-alive`, `upgrade`, `te`, `trailer`,
 * `trailers`, `proxy-*`, `x-accel-*` and `x-sendfile`.
 *
 * The GUC headers are added in front of the response's own, and a name the
 * response already carries is dropped from the GUC list
 * (`addHeadersIfNotIncluded`, `Response.hs:259-261`): the page headers
 * (`Content-Range`, `Content-Location`, `Preference-Applied`, a `Location`) win
 * over what the database asked for. `Content-Type` is not among them at that
 * point — PostgREST composes the overridden headers itself and never adds its
 * `MediaType.toContentType` — so it is handled in {@link applyGucHeaders}.
 *
 * The same name/value checks govern the headers of a `RAISE sqlstate 'PGRST'`
 * error ({@link sanitizeRaiseHeaders}), except that the raise drops what it
 * cannot send instead of failing: the raise is already an error response, and
 * upstream passes those headers through unvalidated.
 */
import { AnygrestError } from '../errors.js';

/** One `response.headers` entry (`Response/GucHeader.hs` `GucHeader`). */
export interface GucHeader {
  name: string;
  value: string;
}

/**
 * RFC 9110 `token` (the only valid header field name): `tchar` is
 * `! # $ % & ' * + - . ^ _ ` | ~`, DIGIT and ALPHA.
 */
export const HEADER_NAME_TOKEN = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/;

/**
 * Control characters a response header value may not carry. HTAB (0x09) is
 * allowed; CR, LF, NUL, the other C0 controls, DEL (0x7F) and the C1 controls
 * are not, and undici rejects them a `TypeError` at `Headers.append`.
 */
const CONTROL_CHAR = /[\u0000-\u0008\u000A-\u001F\u007F-\u009F]/;

/** True when `name` is a valid RFC 9110 header field name (a token). */
export function isValidHeaderName(name: string): boolean {
  return HEADER_NAME_TOKEN.test(name);
}

/** True when `value` is a valid HTTP field value: no control characters but HTAB. */
export function isValidHeaderValue(value: string): boolean {
  return !CONTROL_CHAR.test(value);
}

/** A name that names the negotiated media type, which a GUC may replace. */
const CONTENT_TYPE = 'content-type';
/**
 * Headers the server alone may set, whatever the database asks: body framing
 * (`content-length`, `transfer-encoding`, `connection`), the rest of HTTP/1.1's
 * hop-by-hop set (`keep-alive`, `upgrade`, `te`, `trailer(s)`), `proxy-*`
 * (forwarding and proxy auth), the web server's file/redirect hooks
 * (`x-accel-*`, `x-sendfile`) and the CSP family a database routine has no
 * business setting. The same list governs `response.headers` GUCs and the
 * headers of a `RAISE sqlstate 'PGRST'` error ({@link sanitizeRaiseHeaders}),
 * so the two database-controlled channels cannot be played against each other.
 */
export function isRefusedResponseHeader(name: string): boolean {
  if (
    name === 'content-length' ||
    name === 'transfer-encoding' ||
    name === 'connection' ||
    name === 'keep-alive' ||
    name === 'upgrade' ||
    name === 'te' ||
    name === 'trailer' ||
    name === 'trailers' ||
    name === 'x-sendfile' ||
    name === 'content-security-policy' ||
    name === 'content-security-policy-report-only'
  ) {
    return true;
  }
  return name.startsWith('proxy-') || name.startsWith('x-accel-');
}

/** One RAISE header that was dropped, and why. */
export interface DroppedResponseHeader {
  name: string;
  reason: 'invalid-name' | 'invalid-value' | 'refused';
}

/**
 * Why `name`/`value` may not be sent as an error response header, or `null`
 * when it may. Shared by the GUC and `RAISE PGRST` header paths.
 */
export function refusedResponseHeaderReason(name: string, value: string): DroppedResponseHeader['reason'] | null {
  if (!isValidHeaderName(name)) return 'invalid-name';
  if (!isValidHeaderValue(value)) return 'invalid-value';
  if (isRefusedResponseHeader(name.toLowerCase())) return 'refused';
  return null;
}

/**
 * The headers of a `RAISE sqlstate 'PGRST'` error, filtered to the ones a
 * response may carry.
 *
 * PostgREST passes the routine's `headers` object to WAI unchanged, so any
 * header the routine names reaches the client. anygrest keeps the legitimate
 * ones (`WWW-Authenticate`, `Content-Location`, `Preference-Applied`,
 * `Cache-Control`, custom headers, `Set-Cookie` like the GUC path) and drops,
 * without failing the error, any header the GUC path refuses
 * (`PGRST111`): a name that is not an RFC 9110 token, a value with a control
 * character (CR/LF/NUL/…), and the hop-by-hop, framing, proxy/routing and CSP
 * names of {@link isRefusedResponseHeader}. A dropped header never reaches
 * `Headers`, so it cannot raise an undici `TypeError` or split the response.
 *
 * `Content-Type` is dropped too: the error body is JSON and
 * `errorResponseInit` fixes the media type, so a raise cannot label it
 * otherwise (a GUC may replace it because `applyGucHeaders` runs after the
 * media type is negotiated; an error's body is never negotiated).
 */
export function sanitizeRaiseHeaders(record: Readonly<Record<string, string>>): {
  headers: Record<string, string>;
  dropped: DroppedResponseHeader[];
} {
  const headers: Record<string, string> = {};
  const dropped: DroppedResponseHeader[] = [];
  for (const [name, value] of Object.entries(record)) {
    if (name.toLowerCase() === CONTENT_TYPE) {
      dropped.push({ name, reason: 'refused' });
      continue;
    }
    const reason = refusedResponseHeaderReason(name, value);
    if (reason !== null) {
      dropped.push({ name, reason });
      continue;
    }
    headers[name] = value;
  }
  return { headers, dropped };
}

/** The `500 PGRST111` a GUC header with an invalid name, value or refused name raises. */
function invalidGucHeader(reason: string): AnygrestError {
  return new AnygrestError(500, 'PGRST111', `response.headers guc ${reason}`);
}

/**
 * `decodeGucHeaders` (`Response.hs:252-254`): the document is an array of
 * single-key objects with string values. `undefined` means no overrides; any
 * other shape is `GucHeadersError`.
 */
export function decodeGucHeaders(raw: string | undefined): GucHeader[] {
  if (raw === undefined) return [];
  let document: unknown;
  try {
    document = JSON.parse(raw);
  } catch {
    throw gucHeadersError();
  }
  if (!Array.isArray(document)) throw gucHeadersError();
  const headers = document.map((entry) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw gucHeadersError();
    const keys = Object.keys(entry);
    if (keys.length !== 1) throw gucHeadersError();
    const value = (entry as Record<string, unknown>)[keys[0]!];
    if (typeof value !== 'string') throw gucHeadersError();
    return { name: keys[0]!, value };
  });
  validateGucHeaders(headers);
  return headers;
}

/**
 * Refuses a GUC header whose name is not an RFC token, whose value carries a
 * control character, or whose name the HTTP layer owns (`500 PGRST111`). Runs
 * on the decoded list and again in {@link applyGucHeaders} so every caller is
 * covered, whether the document came from the GUC or was built directly.
 */
export function validateGucHeaders(headers: readonly GucHeader[]): void {
  for (const header of headers) {
    const name = header.name;
    const reason = refusedResponseHeaderReason(name, header.value);
    if (reason === 'invalid-name') {
      throw invalidGucHeader(`has an invalid header name: ${JSON.stringify(name)}`);
    }
    if (reason === 'invalid-value') {
      throw invalidGucHeader(`has an invalid value for header ${JSON.stringify(name)}`);
    }
    if (reason === 'refused') {
      throw invalidGucHeader(`must not set the ${name} header`);
    }
  }
}

/**
 * `decodeGucStatus` (`Response.hs:256-258`): `decimal` reads the leading
 * integer of the text, so `201 Created` is `201` and text without digits is
 * `GucStatusError`. A value outside HTTP's range could not become a `Response`
 * status, so it is refused as well rather than crashing the host.
 */
export function decodeGucStatus(raw: string | undefined): number | null {
  if (raw === undefined) return null;
  // `decimal` skips a leading `+`/`-` and needs at least one digit.
  const match = /^[+-]?\d+/.exec(raw);
  if (!match) throw gucStatusError();
  const status = Number(match[0]);
  if (!Number.isInteger(status) || status < 100 || status > 599) throw gucStatusError();
  return status;
}

function gucHeadersError(): AnygrestError {
  return new AnygrestError(
    500,
    'PGRST111',
    'response.headers guc must be a JSON array composed of objects with a single key and a string value',
  );
}

function gucStatusError(): AnygrestError {
  return new AnygrestError(500, 'PGRST112', 'response.status guc must be a valid status code');
}

/**
 * The response a `response.headers` GUC asks for, from the one anygrest built.
 *
 * PostgREST's arms that include the media type (`Response.hs:137,178`) send it
 * only once the GUC headers are known, so a GUC `Content-Type` replaces the
 * negotiated one; the arms without a media type (a write with `Prefer:
 * return=minimal`, `Response.hs:125,163`) add the GUC headers to a response with
 * none, `Content-Type` included. Every other name present in the response wins
 * over the GUC (`addHeadersIfNotIncluded`), and a framing header is always the
 * server's: a GUC `Content-Length` would not match the bytes sent. The list is
 * validated first (`500 PGRST111`), so an invalid or refused name never
 * reaches `Headers.append`.
 */
export function applyGucHeaders(response: Response, headers: readonly GucHeader[]): Response {
  if (headers.length === 0) return response;
  validateGucHeaders(headers);
  // `addHeadersIfNotIncluded` prepends the GUC headers to the response's own,
  // so a name the response does not carry is added and a repeated name (two
  // `Set-Cookie`s) keeps every value.
  const out = new Headers();
  const carried = new Set<string>();
  for (const header of headers) {
    const name = header.name.toLowerCase();
    // A media type is only added when the response has none: the arms that
    // send one compose it after the GUC list (`Response.hs:137,178`), the arms
    // that send none let the GUC provide it (`Response.hs:125,163`).
    if (name !== CONTENT_TYPE && response.headers.has(name)) continue;
    out.append(header.name, header.value);
    carried.add(name);
  }
  response.headers.forEach((value, name) => {
    if (carried.has(name.toLowerCase())) return;
    out.append(name, value);
  });
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers: out });
}

/**
 * The same body and headers under the GUC status, if one was set. A `204` or
 * `304` may not carry a length or a media type, so both are dropped then.
 */
export function applyGucStatus(response: Response, status: number): Response {
  if (status === response.status) return response;
  const out = new Headers(response.headers);
  if (status === 204 || status === 304) {
    out.delete('content-length');
    out.delete('content-type');
  }
  // The `Response` constructor refuses any body for `204`/`304`, so the GUC
  // status drops one; the headers above are kept as they were.
  const body = status === 204 || status === 304 ? null : response.body;
  return new Response(body, { status, statusText: response.statusText, headers: out });
}
