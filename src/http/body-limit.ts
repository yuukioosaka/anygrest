/**
 * The request body size limit (anygrest extension; PostgREST has none).
 *
 * Every route reads its body through {@link readRequestBody} — the table
 * writes (JSON, CSV, form-urlencoded) and `/rpc/<name>` (JSON, form, bare text
 * and `application/octet-stream`) — and a request handed to a `beforeRequest`
 * hook or a custom route carries a body that enforces the same limit through
 * {@link limitRequestBody}. Reading through `Request.text()` or
 * `Request.json()` directly would not: those materialise the whole body first,
 * so one chunked request of a few hundred MB could exhaust the process before
 * any parser saw it.
 *
 * The limit is enforced twice:
 *
 * 1. From `Content-Length`, when the client states one, before a byte is read:
 *    a larger length is refused at once with `413 PGRST113`.
 * 2. From the bytes actually received, when the length is absent (a chunked
 *    body) or understated: the stream is read up to `maxBytes + 1` bytes and
 *    the read stops the moment the limit is crossed, so a lying or absent
 *    length costs at most the limit plus one chunk of memory.
 *
 * The limit is counted in bytes (`TextEncoder` / `byteLength`), never in UTF-16
 * code units, so a multibyte character cannot slip a larger body past it.
 */
import { AnygrestError } from '../errors.js';

/**
 * The default `maxBodyBytes`: 10 MiB, the request body size a common reverse
 * proxy (nginx `client_max_body_size`) allows by default, so a server put
 * behind one keeps working unchanged while a direct client cannot post
 * unbounded bodies.
 */
export const DEFAULT_MAX_BODY_BYTES = 10 * 1024 * 1024;

/** A read whose size the limit cannot know until the bytes arrive. */
export interface BodyLimit {
  /** The largest body accepted, in bytes (`Infinity` means unlimited). */
  readonly maxBytes: number;
}

/**
 * The limit a request runs under: 10 MiB by default, or the configured byte
 * count. `0` and `Infinity` limit nothing; `NaN`, a negative or a non-number
 * is a misconfiguration and fails the start rather than quietly disabling the
 * protection.
 */
export function resolveBodyLimit(maxBodyBytes: number | undefined): BodyLimit {
  if (maxBodyBytes === undefined) return { maxBytes: DEFAULT_MAX_BODY_BYTES };
  if (typeof maxBodyBytes !== 'number' || Number.isNaN(maxBodyBytes) || maxBodyBytes < 0) {
    throw new RangeError(
      `anygrest: maxBodyBytes must be a non-negative number of bytes, or Infinity (got ${String(maxBodyBytes)})`,
    );
  }
  // `0` and `Infinity` both mean unlimited: a zero-byte limit would refuse
  // even an empty body, which no caller wants.
  if (maxBodyBytes === 0 || !Number.isFinite(maxBodyBytes)) return { maxBytes: Number.POSITIVE_INFINITY };
  return { maxBytes: maxBodyBytes };
}

/** The `Content-Length` a request states, or `null` when it states none this can trust. */
function declaredLength(request: Request): number | null {
  const raw = request.headers.get('content-length');
  if (raw === null || !/^\s*\d+\s*$/.test(raw)) return null;
  const length = Number(raw);
  return Number.isSafeInteger(length) ? length : null;
}

/** The request refused by `Content-Length` alone, before any byte is read. */
export function refuseOversizedBody(request: Request, limit: BodyLimit): void {
  const declared = declaredLength(request);
  if (declared !== null && declared > limit.maxBytes) throw AnygrestError.payloadTooLarge(limit.maxBytes);
}

/**
 * The `413 PGRST113` error a failed body read means, or `null` for a read that
 * failed for another reason (a client that disconnected mid-body).
 */
export function bodyLimitError(error: unknown): AnygrestError | null {
  if (error instanceof AnygrestError) return error;
  // A host or a stream implementation may re-wrap the reason it was errored
  // with; the `413` it carries is still the body limit's.
  if (
    error !== null &&
    typeof error === 'object' &&
    (error as { status?: unknown }).status === 413 &&
    typeof (error as { code?: unknown }).code === 'string' &&
    typeof (error as { toJSON?: unknown }).toJSON === 'function'
  ) {
    return error as AnygrestError;
  }
  return null;
}

/**
 * Reads a request body, refusing one larger than `limit.maxBytes` with
 * `413 PGRST113`.
 *
 * `form: 'text'` (the default) decodes the body as UTF-8, replacing malformed
 * sequences with U+FFFD exactly like `Request.text()`. `form: 'bytes'` keeps
 * the raw bytes (`Request.arrayBuffer()`), which `application/octet-stream`
 * routine arguments need: decoding them as UTF-8 would reject `0x00` and
 * rewrite every non-ASCII byte.
 */
export async function readRequestBody(request: Request, limit: BodyLimit, form?: 'text'): Promise<string>;
export async function readRequestBody(
  request: Request,
  limit: BodyLimit,
  form: 'bytes',
): Promise<Uint8Array>;
export async function readRequestBody(
  request: Request,
  limit: BodyLimit,
  form: 'text' | 'bytes' = 'text',
): Promise<string | Uint8Array> {
  refuseOversizedBody(request, limit);
  const body = request.body;
  if (body === null) return form === 'bytes' ? new Uint8Array(0) : '';
  // Unlimited: the platform reader is the cheapest way to the whole body.
  if (limit.maxBytes === Number.POSITIVE_INFINITY) {
    return form === 'bytes' ? new Uint8Array(await request.arrayBuffer()) : request.text();
  }
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value === undefined) continue;
      total += value.byteLength;
      if (total > limit.maxBytes) {
        // Stop the source now rather than reading the rest of an oversized
        // body. The chunk that crossed the limit is counted but its bytes are
        // never decoded or kept beyond this stack frame.
        chunks.length = 0;
        await reader.cancel().catch(() => undefined);
        throw AnygrestError.payloadTooLarge(limit.maxBytes);
      }
      chunks.push(value);
    }
  } catch (error) {
    throw bodyLimitError(error) ?? error;
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // `cancel()` already released the lock; releasing twice is harmless.
    }
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  if (form === 'bytes') return combined;
  return new TextDecoder().decode(combined);
}

/**
 * Replaces the request's body with one that fails with `413 PGRST113` as soon
 * as it yields more than `limit.maxBytes`, while keeping every other property
 * of the request.
 *
 * The app reads its own bodies through {@link readRequestBody}, which enforces
 * the limit directly. This wrapper is for the code it hands the `Request` to —
 * a `beforeRequest` hook, a custom route handler — so `context.request.text()`,
 * `.json()` and `.arrayBuffer()` are bounded too, and so the stream drains the
 * rest of an oversized body (the status line can only be written once the body
 * has been consumed) instead of leaving it in the socket.
 */
export function limitRequestBody(request: Request, limit: BodyLimit, lazy = false): Request {
  const maxBytes = limit.maxBytes;
  if (!Number.isFinite(maxBytes) || request.body === null) return request;
  const source = request.body;
  const declared = declaredLength(request);
  // A stated length over the limit is refused before the stream is touched:
  // a host that hands the stream through untouched (the `node:http` bridge)
  // must not be able to read an oversized body into memory, and the answer is
  // the same `413 PGRST113` `refuseOversizedBody` gives.
  if (declared !== null && declared > maxBytes) {
    return withBodyGetter(request, () => refusedBody(maxBytes));
  }
  if (lazy && declared !== null && declared <= maxBytes) {
    // This is a normal request body that the app's own readers will consume.
    // The app reads through {@link readRequestBody}, which enforces the limit
    // itself, so the wrapper would be install-and-remove work on every write
    // with a stated length. What it still adds is the hook/route protection:
    // `request.body` is a getter, so user code that takes the stream (or
    // `.text()`) gets the limited wrapper constructed on first access, while
    // a request whose body is never touched by user code pays nothing.
    return withBodyGetter(request, () => limitedBody(source, maxBytes));
  }
  return limitedRequest(request, source, maxBytes);
}

/**
 * `request` as a copy whose `body` getter builds `create()` on first access
 * and then stays that one stream. Every other property/method of the request
 * reads `this.body`, so `request.text()` and friends go through the getter
 * as well.
 */
function withBodyGetter(request: Request, create: () => ReadableStream<Uint8Array>): Request {
  let built: ReadableStream<Uint8Array> | undefined;
  const copy = new Request(request, { body: request.body, duplex: 'half' } as RequestInit & { duplex: 'half' });
  Object.defineProperty(copy, 'body', {
    configurable: true,
    get() {
      built ??= create();
      return built;
    },
  });
  return copy;
}

/** `request` with its body replaced by the stream `limitedBody` builds eagerly. */
function limitedRequest(request: Request, source: ReadableStream<Uint8Array>, maxBytes: number): Request {
  // `duplex: 'half'` is required by the Fetch standard for a streamed request
  // body; the DOM `RequestInit` type does not declare it yet.
  return new Request(request, {
    body: limitedBody(source, maxBytes),
    duplex: 'half',
  } as RequestInit & { duplex: 'half' });
}

/**
 * `source` re-wrapped so that reading more than `maxBytes` bytes fails with
 * `413 PGRST113`.
 */
function limitedBody(source: ReadableStream<Uint8Array>, maxBytes: number): ReadableStream<Uint8Array> {
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  let total = 0;
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const active = (reader ??= source.getReader());
      for (;;) {
        let result: ReadableStreamReadResult<Uint8Array>;
        try {
          result = await active.read();
        } catch (error) {
          controller.error(bodyLimitError(error) ?? error);
          return;
        }
        if (result.done) {
          controller.close();
          return;
        }
        const value = result.value;
        if (value === undefined || value.byteLength === 0) continue;
        total += value.byteLength;
        if (total > maxBytes) {
          // Answer at once with `413 PGRST113`; the app drains what the client
          // still had in flight before the response goes out (`drainRequestBody`).
          controller.error(AnygrestError.payloadTooLarge(maxBytes));
          return;
        }
        controller.enqueue(value);
        return;
      }
    },
    cancel(reason) {
      if (reader !== null) return reader.cancel(reason).catch(() => undefined);
      return source.cancel(reason).catch(() => undefined);
    },
  });
  return body;
}

/**
 * Drains a request's body without keeping it. A refused request (an oversized
 * body, a 401 that arrived with a body) still has its source stream open: the
 * response goes out only after the body has been consumed, and a proxy in
 * between would otherwise reset the connection. One chunk is held at a time,
 * never accumulated, and the drain is bounded so a hostile endless stream
 * cannot hold the request open forever.
 */
export async function drainRequestBody(request: Request): Promise<void> {
  const body = request.body;
  if (body === null) return;
  const reader = body.getReader();
  try {
    await drain(reader);
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Already released by `cancel()`; releasing twice is harmless.
    }
  }
}

/** A body that fails with `413 PGRST113` as soon as it is read. */
function refusedBody(maxBytes: number): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      controller.error(AnygrestError.payloadTooLarge(maxBytes));
    },
  });
}

/** Reads and discards a stream's remainder, bounded to a fixed chunk count. */
async function drain(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<void> {
  const MAX_CHUNKS = 4096;
  try {
    for (let index = 0; index < MAX_CHUNKS; index += 1) {
      const { done } = await reader.read();
      if (done) break;
    }
  } catch {
    // Already errored or cancelled: nothing left to drain.
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}
