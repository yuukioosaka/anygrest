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
 * The GUC headers are added in front of the response's own, and a name the
 * response already carries is dropped from the GUC list
 * (`addHeadersIfNotIncluded`, `Response.hs:259-261`): the page headers
 * (`Content-Range`, `Content-Location`, `Preference-Applied`, a `Location`) win
 * over what the database asked for. `Content-Type` is not among them at that
 * point — PostgREST composes the overridden headers itself and never adds its
 * `MediaType.toContentType` — so it is handled in {@link applyGucHeaders}.
 */
import { AnygrestError } from '../errors.js';

/** One `response.headers` entry (`Response/GucHeader.hs` `GucHeader`). */
export interface GucHeader {
  name: string;
  value: string;
}

/** A name that names the negotiated media type, which a GUC may replace. */
const CONTENT_TYPE = 'content-type';
/** Framing the server decides, which a GUC never overrides. */
const BODY_FRAMING = new Set(['content-length', 'transfer-encoding', 'connection']);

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
  return document.map((entry) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw gucHeadersError();
    const keys = Object.keys(entry);
    if (keys.length !== 1) throw gucHeadersError();
    const value = (entry as Record<string, unknown>)[keys[0]!];
    if (typeof value !== 'string') throw gucHeadersError();
    return { name: keys[0]!, value };
  });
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
 * server's: a GUC `Content-Length` would not match the bytes sent.
 */
export function applyGucHeaders(response: Response, headers: readonly GucHeader[]): Response {
  if (headers.length === 0) return response;
  // `addHeadersIfNotIncluded` prepends the GUC headers to the response's own,
  // so a name the response does not carry is added and a repeated name (two
  // `Set-Cookie`s) keeps every value.
  const out = new Headers();
  const carried = new Set<string>();
  for (const header of headers) {
    const name = header.name.toLowerCase();
    if (BODY_FRAMING.has(name)) continue;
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
