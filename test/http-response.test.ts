/**
 * Unit tests for the pure helpers of `src/http/response.ts`: content types,
 * media negotiation, custom media handlers, range arithmetic and the `Allow`
 * lists.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { AnygrestError } from '../src/errors.ts';
import {
  CSV_CONTENT_TYPE,
  JSON_CONTENT_TYPE,
  JSON_MEDIA_TYPES,
  JSON_STRIP_CONTENT_TYPE,
  RPC_ALLOW,
  RPC_POST_ALLOW,
  SCALAR_MEDIA_TYPES,
  SINGULAR_JSON_STRIP_CONTENT_TYPE,
  TABLE_ALLOW,
  VARY,
  acceptMediaType,
  contentLocation,
  contentTypeOf,
  corsHeaders,
  csvBody,
  csvResponse,
  customHandlerOf,
  headResponse,
  infoResponse,
  invalidRange,
  jsonResponse,
  methodNotAllowed,
  negotiateHandler,
  negotiateMediaType,
  negotiatedByProfile,
  pageWindow,
  parseHttpAccept,
  parseRangeHeader,
  rpcAllow,
  sameMediaType,
  tableAllow,
  wholeRangeStatus,
  type MediaHandlerTable,
  type MediaType,
  type ProtocolOptions,
} from '../src/http/response.ts';
import type { LegacyHandler, MediaHandlerMeta, SchemaCache } from '../src/db/schema.ts';

const AGGREGATE: LegacyHandler = { kind: 'aggregate', schema: 'public', name: 'render' };

function meta(over: Partial<MediaHandlerMeta> = {}): MediaHandlerMeta {
  return { target: {}, media: 'application/vnd.custom+json', handler: AGGREGATE, ...over };
}

function schemaOf(...handlers: MediaHandlerMeta[]): SchemaCache {
  return { mediaHandlers: handlers } as unknown as SchemaCache;
}

function expectError(fn: () => unknown): AnygrestError {
  try {
    fn();
  } catch (error) {
    assert.ok(error instanceof AnygrestError);
    return error;
  }
  assert.fail('expected an AnygrestError');
}

describe('contentTypeOf', () => {
  it('spells the charset for the text types and nothing for the byte streams', () => {
    assert.equal(contentTypeOf('json'), JSON_CONTENT_TYPE);
    assert.equal(contentTypeOf('singular-json'), 'application/vnd.pgrst.object+json; charset=utf-8');
    assert.equal(contentTypeOf('singular-json-strip'), SINGULAR_JSON_STRIP_CONTENT_TYPE);
    assert.equal(contentTypeOf('array-json-strip'), JSON_STRIP_CONTENT_TYPE);
    assert.equal(contentTypeOf('csv'), CSV_CONTENT_TYPE);
    assert.equal(contentTypeOf('text'), 'text/plain; charset=utf-8');
    assert.equal(contentTypeOf('xml'), 'text/xml; charset=utf-8');
    assert.equal(contentTypeOf('octet-stream'), 'application/octet-stream');
    assert.equal(contentTypeOf('openapi'), 'application/openapi+json; charset=utf-8');
    assert.equal(contentTypeOf('geojson'), 'application/geo+json; charset=utf-8');
  });

  it('takes a custom media type from its own name', () => {
    assert.equal(contentTypeOf({ other: 'text/plain' }), 'text/plain; charset=utf-8');
    assert.equal(contentTypeOf({ other: 'text/xml' }), 'text/xml; charset=utf-8');
    assert.equal(contentTypeOf({ other: 'application/vnd.custom+json' }), 'application/vnd.custom+json');
    assert.equal(contentTypeOf({ other: 'image/png' }), 'image/png');
  });
});

describe('media types', () => {
  it('compares media types by their mime string for custom ones', () => {
    assert.equal(sameMediaType('json', 'json'), true);
    assert.equal(sameMediaType('json', 'csv'), false);
    assert.equal(sameMediaType({ other: 'image/png' }, { other: 'image/png' }), true);
    assert.equal(sameMediaType({ other: 'image/png' }, { other: 'image/gif' }), false);
    assert.equal(sameMediaType({ other: 'image/png' }, 'json'), false);
    assert.equal(sameMediaType('json', { other: 'image/png' }), false);
  });

  it('ranks Accept entries by q, keeping header order on a tie', () => {
    assert.deepEqual(parseHttpAccept('text/csv;q=0.5, application/json'), ['application/json', 'text/csv;q=0.5']);
    assert.deepEqual(parseHttpAccept('text/csv;q=0.5, application/json;q=0.5'), ['text/csv;q=0.5', 'application/json;q=0.5']);
    // A malformed q value is not a number: the entry keeps the default of 1.
    assert.deepEqual(parseHttpAccept('text/csv;q=1.2.3, application/json;q=0.5'), ['text/csv;q=1.2.3', 'application/json;q=0.5']);
    assert.deepEqual(parseHttpAccept(null), ['*/*']);
    // A header with no entries at all leaves nothing to negotiate.
    assert.deepEqual(parseHttpAccept(' , '), []);
  });

  it('decodes the Accept media types PostgREST knows', () => {
    assert.equal(acceptMediaType('application/json'), 'json');
    assert.equal(acceptMediaType('application/vnd.pgrst.object+json'), 'singular-json');
    assert.equal(acceptMediaType('application/vnd.pgrst.object+json; nulls=stripped'), 'singular-json-strip');
    assert.equal(acceptMediaType('application/vnd.pgrst.array+json;nulls=stripped'), 'array-json-strip');
    assert.equal(acceptMediaType('text/csv'), 'csv');
    assert.equal(acceptMediaType('application/geo+json'), 'geojson');
    assert.equal(acceptMediaType('application/openapi+json'), 'openapi');
    assert.equal(acceptMediaType('application/openapi'), 'openapi');
    assert.deepEqual(acceptMediaType('application/vnd.custom+json'), { other: 'application/vnd.custom+json' });
    assert.deepEqual(acceptMediaType('image/png'), { other: 'image/png' });
  });

  it('returns null when no Accept entry decodes', () => {
    assert.equal(acceptMediaType('nonsense'), null);
    assert.equal(acceptMediaType('nonsense, also-nonsense'), null);
    assert.equal(acceptMediaType('text/csv, nonsense'), 'csv');
    assert.equal(acceptMediaType('nonsense, application/json'), 'json');
    // A media type parameter does not hide the type itself.
    assert.equal(acceptMediaType('application/json; charset'), 'json');
  });

  it('negotiates the first available media type, skipping the undecodable entries', () => {
    assert.equal(negotiateMediaType(null), 'json');
    assert.equal(negotiateMediaType('text/csv, application/json'), 'csv');
    assert.equal(negotiateMediaType('text/csv', JSON_MEDIA_TYPES), 'csv');
    assert.equal(negotiateMediaType('application/vnd.pgrst.object+json'), 'singular-json');
    assert.equal(negotiateMediaType('application/vnd.pgrst.object+json', SCALAR_MEDIA_TYPES), 'singular-json');
  });

  it('answers 406 PGRST107 listing the Accept entries when nothing is available', () => {
    const error = expectError(() => negotiateMediaType('image/png, text/plain'));
    assert.equal(error.status, 406);
    assert.equal(error.code, 'PGRST107');
    assert.equal(error.message, 'None of these media types are available: image/png, text/plain');

    const none = expectError(() => negotiateMediaType('text/csv', []));
    assert.equal(none.message, 'None of these media types are available: text/csv');

    // An Accept header that holds no entry at all names the any-type.
    const empty = expectError(() => negotiateMediaType(' , ', []));
    assert.equal(empty.message, 'None of these media types are available: */*');
  });
});

describe('negotiateHandler and custom media handlers', () => {
  it('returns the vendored PGRST types without consulting the handlers', () => {
    const schema = schemaOf();
    const subject = { defaultSelect: true };
    assert.equal(negotiateHandler('application/vnd.pgrst.object+json', schema, subject), 'singular-json');
    assert.equal(negotiateHandler('application/vnd.pgrst.object+json;nulls=stripped', schema, subject), 'singular-json-strip');
    assert.equal(negotiateHandler('application/vnd.pgrst.array+json;nulls=stripped', schema, subject), 'array-json-strip');
  });

  it('skips entries that do not decode and returns null when no handler matches', () => {
    const schema = schemaOf();
    assert.equal(negotiateHandler('nonsense, application/vnd.pgrst.object+json', schema, { defaultSelect: true }), 'singular-json');
    assert.equal(negotiateHandler('text/csv', schema, { defaultSelect: true }), null);
    assert.equal(negotiateHandler(null, schema, { defaultSelect: true }), null);
  });

  it('resolves a wildcard-domain function handler to the byte stream', () => {
    const schema = schemaOf(meta({ function: 'render', wildcard: true, media: '*/*' }));
    assert.deepEqual(negotiateHandler('*/*', schema, { function: 'render', defaultSelect: true }), {
      other: 'application/octet-stream',
    });
    // The wildcard probe needs the default select, like every aggregate.
    assert.equal(negotiateHandler('*/*', schema, { function: 'render', defaultSelect: false }), null);
    assert.equal(negotiateHandler('*/*', schema, { function: 'other', defaultSelect: true }), null);
  });

  it('resolves a relation handler only with the default select', () => {
    const schema = schemaOf(meta({ target: { relation: 'posts' }, media: 'application/vnd.custom+json' }));
    assert.deepEqual(
      negotiateHandler('application/vnd.custom+json', schema, { relation: 'posts', defaultSelect: true }),
      { other: 'application/vnd.custom+json' },
    );
    assert.equal(negotiateHandler('application/vnd.custom+json', schema, { relation: 'posts', defaultSelect: false }), null);
    assert.equal(negotiateHandler('application/vnd.custom+json', schema, { relation: 'comments', defaultSelect: true }), null);
    assert.equal(negotiateHandler('application/vnd.other+json', schema, { relation: 'posts', defaultSelect: true }), null);
  });

  it('resolves a relation wildcard handler to the byte stream', () => {
    const schema = schemaOf(meta({ target: { relation: 'posts' }, wildcard: true, media: '*/*' }));
    assert.deepEqual(
      negotiateHandler('*/*', schema, { relation: 'posts', defaultSelect: true }),
      { other: 'application/octet-stream' },
    );
    assert.equal(negotiateHandler('*/*', schema, { relation: 'posts', defaultSelect: false }), null);
  });

  it('resolves a scalar function handler by its return type name', () => {
    const schema = schemaOf(
      meta({ target: { type: 'text/plain' }, media: 'text/plain', scalarFunction: true }),
      meta({ target: { type: 'text/plain' }, media: 'text/xml', scalarFunction: true }),
    );
    assert.deepEqual(
      negotiateHandler('text/plain', schema, { returnType: 'public."text/plain"', defaultSelect: false }),
      { other: 'text/plain' },
    );
    // The schema qualification, the quotes and an array suffix all come off.
    assert.deepEqual(
      negotiateHandler('text/plain', schema, { returnType: 'public."TEXT/PLAIN"[]', defaultSelect: false }),
      { other: 'text/plain' },
    );
    assert.equal(negotiateHandler('text/plain', schema, { returnType: 'public."text/other"', defaultSelect: false }), null);
    assert.equal(negotiateHandler('text/plain', schema, { defaultSelect: true }), null);

    // A scalar function handler without a type names no return type at all.
    const untyped = schemaOf(meta({ media: 'text/plain', scalarFunction: true }));
    assert.equal(negotiateHandler('text/plain', untyped, { returnType: 'text/plain', defaultSelect: true }), null);
    // Only a scalar function handler is matched against the return type.
    const setFunction = schemaOf(meta({ target: { type: 'text/plain' }, media: 'text/plain' }));
    assert.equal(negotiateHandler('text/plain', setFunction, { returnType: 'text/plain', defaultSelect: true }), null);
  });

  it('falls back to the anyelement handler whatever the media type', () => {
    const schema = schemaOf(meta({ target: { anyElement: true }, media: 'application/vnd.any+json' }));
    assert.deepEqual(
      negotiateHandler('application/vnd.any+json', schema, { relation: 'posts', defaultSelect: false }),
      { other: 'application/vnd.any+json' },
    );
    assert.equal(negotiateHandler('application/vnd.other+json', schema, { relation: 'posts', defaultSelect: true }), null);
  });

  it('hands a relation its custom aggregate handler', () => {
    const schema = schemaOf(meta({ target: { relation: 'posts' }, media: 'application/vnd.custom+json' }));
    const result = customHandlerOf(schema, 'posts', { other: 'application/vnd.custom+json' });
    assert.deepEqual(result, { handler: AGGREGATE, anyElement: false, jsonbBody: false });
  });

  it('reports an anyelement jsonb handler with its flags', () => {
    const schema = schemaOf(meta({ target: { anyElement: true }, media: 'application/vnd.any+json', jsonbBody: true }));
    const result = customHandlerOf(schema, 'posts', { other: 'application/vnd.any+json' });
    assert.deepEqual(result, { handler: AGGREGATE, anyElement: true, jsonbBody: true });
  });

  it('leaves the builtin renderings and initial handlers to the builtin path', () => {
    const builtin = schemaOf(
      meta({ target: { relation: 'posts' }, media: 'application/vnd.builtin+json', handler: { builtin: 'json' } as unknown as LegacyHandler }),
    );
    assert.equal(customHandlerOf(builtin, 'posts', { other: 'application/vnd.builtin+json' }), undefined);

    for (const kind of ['json', 'csv'] as const) {
      const schema = schemaOf(meta({ target: { relation: 'posts' }, media: 'text/csv', handler: { kind } }));
      assert.equal(customHandlerOf(schema, 'posts', 'csv'), undefined, kind);
    }

    const initial = schemaOf(meta({ target: { relation: 'posts' }, media: 'application/vnd.custom+json', initial: true }));
    assert.equal(customHandlerOf(initial, 'posts', { other: 'application/vnd.custom+json' }), undefined);

    assert.equal(customHandlerOf(schemaOf(), 'posts', { other: 'application/vnd.custom+json' }), undefined);
  });

  it('reads a handler media type from its domain name', () => {
    // A domain named after a type the request grammar does not spell still
    // names its own media type.
    const noSlash = schemaOf(meta({ target: { relation: 'posts' }, media: 'custom' }));
    assert.equal(negotiateHandler('application/vnd.custom+json', noSlash, { relation: 'posts', defaultSelect: true }), null);
    const notAToken = schemaOf(meta({ target: { relation: 'posts' }, media: 'application/bad type' }));
    assert.equal(negotiateHandler('application/vnd.custom+json', notAToken, { relation: 'posts', defaultSelect: true }), null);
  });
});

describe('Allow lists and method errors', () => {
  it('answers a volatile routine with OPTIONS,POST and any other with the read list', () => {
    const schema = (volatile: boolean[]) =>
      ({ functionCandidates: () => volatile.map((flag) => ({ volatile: flag })) }) as unknown as SchemaCache;
    assert.equal(rpcAllow(schema([]), 'fn'), RPC_ALLOW);
    assert.equal(rpcAllow(schema([true, true]), 'fn'), RPC_POST_ALLOW);
    assert.equal(rpcAllow(schema([true, false]), 'fn'), RPC_ALLOW);
  });

  it('advertises the full table list for an unknown relation', () => {
    const schema = { table: () => undefined } as unknown as SchemaCache;
    assert.equal(tableAllow(schema, 'missing'), TABLE_ALLOW);
  });

  it('renders 405 PGRST101 for an RPC method and PGRST117 for a table method', () => {
    const request = new Request('http://localhost/rpc/fn', { method: 'DELETE' });
    const rpc = methodNotAllowed(request, RPC_ALLOW, true);
    assert.equal(rpc.status, 405);
    assert.equal(rpc.code, 'PGRST101');
    assert.equal(rpc.message, 'Cannot use the DELETE method on RPC');
    assert.deepEqual(rpc.headers, { allow: RPC_ALLOW });

    const table = methodNotAllowed(request, TABLE_ALLOW);
    assert.equal(table.status, 405);
    assert.equal(table.code, 'PGRST117');
    assert.equal(table.message, 'Unsupported HTTP method: DELETE');
    assert.deepEqual(table.headers, { allow: TABLE_ALLOW });
  });
});

describe('response bodies', () => {
  it('carries a custom status text on a JSON response', async () => {
    const response = jsonResponse({ ok: true }, { status: 400, statusText: 'Bad Request Custom' });
    assert.equal(response.status, 400);
    assert.equal(response.statusText, 'Bad Request Custom');
    assert.equal(response.headers.get('content-length'), '11');
    assert.deepEqual(await response.json(), { ok: true });
  });

  it('renders an empty CSV result as a bare header line', () => {
    assert.equal(csvBody([]), '\n');
  });

  it('quotes CSV fields the way COPY ... CSV does', () => {
    const body = csvBody([
      { a: null, b: 1, c: 'x,y', d: 'he said "hi"', e: 'line\nbreak', f: undefined },
      { a: true, b: 2, c: 'plain', d: '', e: 'z', f: 'w' },
    ]);
    assert.equal(
      body,
      'a,b,c,d,e,f\n,1,"x,y","he said ""hi""","line\nbreak",\ntrue,2,plain,,z,w',
    );
  });

  it('types a CSV body text/csv with its byte length', async () => {
    const response = csvResponse([{ title: 'ü' }], { status: 200 });
    assert.equal(response.headers.get('content-type'), CSV_CONTENT_TYPE);
    assert.equal(response.headers.get('content-length'), String(Buffer.byteLength('title\nü', 'utf8')));
    assert.equal(await response.text(), 'title\nü');
  });

  it('drops the body and the Content-Length from a HEAD answer', () => {
    const get = new Response('{"a":1}', {
      status: 206,
      headers: { 'content-type': JSON_CONTENT_TYPE, 'content-length': '7', 'content-range': '0-0/1' },
    });
    const head = headResponse(get);
    assert.equal(head.status, 206);
    assert.equal(head.headers.get('content-length'), null);
    assert.equal(head.headers.get('content-type'), JSON_CONTENT_TYPE);
    assert.equal(head.headers.get('content-range'), '0-0/1');
    assert.equal(head.body, null);
  });
});

describe('CORS headers', () => {
  it('echoes a wildcard-listed origin with credentials', () => {
    const request = new Request('http://localhost/posts', { headers: { origin: 'http://any.example' } });
    const headers = corsHeaders(request, { allowedOrigins: ['*'] });
    assert.equal(headers.get('access-control-allow-origin'), 'http://any.example');
    assert.equal(headers.get('access-control-allow-credentials'), 'true');
    assert.equal(headers.has('access-control-expose-headers'), true);
  });

  it('advertises the preflight policy with the configured max age', () => {
    const preflight = new Request('http://localhost/posts', {
      method: 'OPTIONS',
      headers: { origin: 'http://example.com', 'access-control-request-headers': 'Content-Type, X-Custom' },
    });
    const configured = corsHeaders(preflight, { allowedOrigins: ['http://example.com'], maxAge: 600 });
    assert.equal(configured.get('access-control-max-age'), '600');
    assert.equal(configured.get('access-control-allow-methods'), 'GET, POST, PATCH, PUT, DELETE, OPTIONS, HEAD');
    assert.equal(
      configured.get('access-control-allow-headers'),
      'Authorization, Content-Type, X-Custom, Accept, Accept-Language, Content-Language',
    );
    assert.equal(configured.has('access-control-expose-headers'), false);

    const defaulted = corsHeaders(preflight, undefined);
    assert.equal(defaulted.get('access-control-max-age'), '86400');
    assert.equal(defaulted.get('access-control-allow-origin'), '*');
    assert.equal(defaulted.has('access-control-allow-credentials'), false);
  });

  it('adds nothing when the request has no Origin', () => {
    const request = new Request('http://localhost/posts');
    assert.equal(corsHeaders(request, { allowedOrigins: ['http://example.com'] }).size, 0);
  });
});

describe('range helpers', () => {
  const get = (range: string) => new Request('http://localhost/posts', { headers: { range } });

  it('reads a Range header with an open or closed upper bound', () => {
    assert.deepEqual(parseRangeHeader(get('0-5')), { lower: 0, upper: 5 });
    assert.deepEqual(parseRangeHeader(get('2-')), { lower: 2, upper: null });
    assert.deepEqual(parseRangeHeader(get(' 1-1 ')), { lower: 1, upper: 1 });
    assert.deepEqual(parseRangeHeader(get('not-a-range')), { lower: null, upper: null });
    assert.deepEqual(parseRangeHeader(get('99999999999999999999-5')), { lower: null, upper: null });
    assert.deepEqual(parseRangeHeader(get('0-99999999999999999999')), { lower: null, upper: null });
    assert.deepEqual(
      parseRangeHeader(new Request('http://localhost/posts', { method: 'POST', headers: { range: '0-5' } })),
      { lower: null, upper: null },
    );
    assert.deepEqual(parseRangeHeader(new Request('http://localhost/posts')), { lower: null, upper: null });
  });

  it('intersects the header range with limit and offset', () => {
    assert.deepEqual(pageWindow({ lower: null, upper: null }, undefined, undefined), { offset: 0, limit: undefined });
    assert.deepEqual(pageWindow({ lower: null, upper: null }, 0, 0), { offset: 0, limit: undefined });
    assert.deepEqual(pageWindow({ lower: null, upper: null }, 5, 2), { offset: 2, limit: 5 });
    assert.deepEqual(pageWindow({ lower: 0, upper: null }, 5, undefined), { offset: 0, limit: 5 });
    assert.deepEqual(pageWindow({ lower: 2, upper: 10 }, 5, 0), { offset: 2, limit: 3 });
    assert.deepEqual(pageWindow({ lower: 2, upper: 3 }, undefined, undefined), { offset: 2, limit: 2 });
    assert.deepEqual(pageWindow({ lower: 2, upper: null }, undefined, undefined), { offset: 2, limit: undefined });
    assert.deepEqual(pageWindow({ lower: 2, upper: null }, 5, 5), { offset: 2, limit: 8 });
    assert.deepEqual(pageWindow({ lower: 5, upper: 2 }, undefined, undefined), { offset: 5, limit: 0 });
  });

  it('statuses a whole-result page as 206, 200 or 416', () => {
    assert.deepEqual(wholeRangeStatus(0, 2, 5), { status: 206, contentRange: '0-1/5', lower: 0 });
    assert.deepEqual(wholeRangeStatus(0, 5, 5), { status: 200, contentRange: '0-4/5', lower: 0 });
    assert.deepEqual(wholeRangeStatus(10, 0, 5), { status: 416, contentRange: '*/5', lower: 10 });
    // Without a total the page is the whole collection.
    assert.deepEqual(wholeRangeStatus(0, 2, null), { status: 200, contentRange: '0-1/*', lower: 0 });
    assert.deepEqual(wholeRangeStatus(0, 0, null, true), { status: 206, contentRange: '*/*', lower: 0 });
    assert.deepEqual(wholeRangeStatus(0, 1, 5, true), { status: 200, contentRange: '0-0/5', lower: 0 });
    assert.deepEqual(wholeRangeStatus(0, 0, 0, true), { status: 206, contentRange: '*/0', lower: 0 });
    assert.deepEqual(wholeRangeStatus(0, 0, 0, false), { status: 200, contentRange: '*/0', lower: 0 });
  });

  it('builds a 416 PGRST103 with the total when it is known', () => {
    const known = invalidRange(5, 10);
    assert.equal(known.status, 416);
    assert.equal(known.code, 'PGRST103');
    assert.equal(known.message, 'Requested range not satisfiable');
    assert.equal(known.details, 'An offset of 5 was requested, but there are only 10 rows.');
    assert.deepEqual(known.headers, { 'content-range': '*/10' });

    const unknown = invalidRange(5, null);
    assert.equal(unknown.details, 'An offset of 5 was requested, but there are only 0 rows.');
    assert.deepEqual(unknown.headers, {});
  });
});

describe('infoResponse, contentLocation and Content-Profile', () => {
  const options: ProtocolOptions = { schemaName: 'public' };

  it('answers an INFO request with Allow and no body', () => {
    const request = new Request('http://localhost/posts', { method: 'OPTIONS' });
    const response = infoResponse(request, TABLE_ALLOW, options);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('allow'), TABLE_ALLOW);
    assert.equal(response.headers.get('content-length'), '0');
    assert.equal(response.headers.get('vary'), VARY);
    assert.equal(response.headers.get('access-control-allow-origin'), null);
  });

  it('adds Access-Control-Allow-Origin: * for an Origin when asked', () => {
    const request = new Request('http://localhost/posts', { method: 'OPTIONS', headers: { origin: 'http://example.com' } });
    const response = infoResponse(request, null, options, true);
    assert.equal(response.headers.get('access-control-allow-origin'), '*');
    assert.equal(response.headers.get('allow'), null);
    // Without corsAlways the CORS policy answers `*` instead.
    const policy = infoResponse(request, null, options);
    assert.equal(policy.headers.get('access-control-allow-origin'), '*');
  });

  it('omits the query string when there is none and percent-encodes the rest', () => {
    assert.equal(contentLocation('/posts', new URLSearchParams()), '/posts');
    assert.equal(
      contentLocation('/posts', new URLSearchParams('b=2&a=1')),
      '/posts?a=1&b=2',
    );
    assert.equal(contentLocation('/posts', new URLSearchParams([['k', 'ü']])), '/posts?k=%C3%BC');
  });

  it('counts a negotiated profile for a multi-schema server', () => {
    const headers = new Headers({ 'accept-profile': 'public' });
    assert.equal(negotiatedByProfile('GET', headers, ['public']), true);
    assert.equal(negotiatedByProfile('GET', headers, ['public', 'other']), true);
    assert.equal(negotiatedByProfile('GET', new Headers(), ['public', 'other']), true);
    assert.equal(negotiatedByProfile('GET', new Headers(), ['public']), false);
    assert.equal(negotiatedByProfile('GET', new Headers({ 'accept-profile': 'missing' }), ['public']), false);
    assert.equal(negotiatedByProfile('POST', new Headers({ 'content-profile': 'other' }), ['public', 'other']), true);
    assert.equal(negotiatedByProfile('POST', new Headers({ 'accept-profile': 'other' }), ['public']), false);
  });
});

describe('media handler tables', () => {
  it('exposes the handler table shape the negotiation reads', () => {
    const table: MediaHandlerTable = {
      target: { relation: 'posts' },
      media: { other: 'application/vnd.custom+json' },
      handler: AGGREGATE,
    };
    assert.equal(sameMediaType(table.media, { other: 'application/vnd.custom+json' }), true);
    const types: MediaType[] = ['json', 'csv', 'openapi', 'geojson', 'text', 'xml', 'octet-stream'];
    assert.equal(types.every((type) => contentTypeOf(type).length > 0), true);
  });
});
describe('finish, serverTimings and negotiatedByProfile branches', () => {
  it('orders server timings by phase and skips unmeasured phases', async () => {
    const { serverTimings } = await import('../src/http/response.ts');
    assert.deepEqual(serverTimings({ response: 2, jwt: 1 }), [['jwt', 1], ['response', 2]]);
    assert.deepEqual(serverTimings({}), []);
  });

  it('finish keeps existing cache-control and vary headers and adds content-profile', async () => {
    const { finish } = await import('../src/http/response.ts');
    const request = new Request('http://localhost/posts', { headers: { origin: 'http://example.com' } });
    const response = new Response('{}', { status: 200, headers: { 'cache-control': 'private', vary: 'X-Custom' } });
    const finished = finish(request, response, {
      cors: { allowOrigin: '*' },
      cacheControl: null,
      schemaName: 'public',
      negotiatedByProfile: true,
    } as never);
    assert.equal(finished.headers.get('cache-control'), 'private');
    assert.equal(finished.headers.get('vary'), 'X-Custom');
    assert.equal(finished.headers.get('content-profile'), 'public');
    assert.ok(finished.headers.get('access-control-allow-origin'));
    const defaulted = finish(new Request('http://localhost/posts'), new Response('{}'), {
      cors: undefined,
      schemaName: 'public',
      negotiatedByProfile: false,
    } as never);
    assert.equal(defaulted.headers.get('cache-control'), 'no-store');
    assert.equal(defaulted.headers.get('content-profile'), null);
    assert.ok(defaulted.headers.get('vary'));
  });

  it('treats PATCH, PUT and DELETE as writes for the profile header', async () => {
    const { negotiatedByProfile } = await import('../src/http/response.ts');
    for (const method of ['PATCH', 'PUT', 'DELETE']) {
      assert.equal(negotiatedByProfile(method, new Headers({ 'content-profile': 'other' }), ['public', 'other']), true);
      assert.equal(negotiatedByProfile(method, new Headers(), ['public']), false);
    }
    assert.equal(negotiatedByProfile('OPTIONS', new Headers({ 'accept-profile': 'other' }), ['public', 'other']), true);
  });
});
describe('response helper branches', () => {
  it('builds empty responses, strips nulls recursively and detects preflight', async () => {
    const { emptyResponse, stripNulls, isPreflight, readOnlyAllow, tableAllow, parseRangeHeader, rangeStatus } = await import('../src/http/response.ts');
    const empty = emptyResponse(204, new Headers({ 'x-a': '1' }));
    assert.equal(empty.status, 204);
    assert.equal(empty.headers.get('x-a'), '1');
    assert.deepEqual(stripNulls({ a: null, b: [1, null, { c: null, d: 2 }] }), { b: [1, null, { d: 2 }] });
    assert.equal(stripNulls(null), null);
    assert.equal(isPreflight(new Request('http://localhost', { method: 'OPTIONS', headers: { origin: 'http://x' } })), true);
    assert.equal(isPreflight(new Request('http://localhost', { method: 'OPTIONS' })), false);
    assert.equal(readOnlyAllow({} as never), 'OPTIONS,GET,HEAD');
    const table = { name: 'posts', readOnly: false, insertable: true, updatable: true, deletable: true, primaryKey: ['id'] };
    assert.match(tableAllow({ table: () => table } as never, 'posts'), /PUT/);
    const noKey = { ...table, primaryKey: [] };
    assert.doesNotMatch(tableAllow({ table: () => noKey } as never, 'posts'), /PUT/);
    const autoView = { ...table, primaryKey: [], autoUpdatable: true };
    assert.match(tableAllow({ table: () => autoView } as never, 'posts'), /PUT/);
    assert.match(tableAllow({ table: () => ({ ...table, readOnly: true }) } as never, 'posts'), /^OPTIONS,GET,HEAD$/);
    assert.equal(tableAllow({ table: () => undefined } as never, 'missing'), 'OPTIONS,GET,HEAD,POST,PUT,PATCH,DELETE');
    assert.throws(() => parseRangeHeader(new Request('http://localhost', { headers: { range: '5-2' } })), /not satisfiable/);
    const read = rangeStatus(0, 1, null, false);
    assert.equal(read.status, 200);
    const partial = rangeStatus(0, 1, 3, true);
    assert.equal(partial.status, 206);
  });

  it('adds trace and server-timing headers in finish', async () => {
    const { finish } = await import('../src/http/response.ts');
    const request = new Request('http://localhost/posts', { headers: { 'x-trace': 'abc', origin: 'http://x' } });
    const finished = finish(request, new Response('{}', { status: 200 }), {
      cors: undefined,
      cacheControl: 'no-store',
      serverTiming: true,
    } as never, { traceHeader: 'x-trace', serverTiming: [['jwt', 1.2345]] });
    assert.equal(finished.headers.get('x-trace'), 'abc');
    assert.equal(finished.headers.get('server-timing'), 'jwt;dur=1.234');
    const noTrace = finish(new Request('http://localhost/posts'), new Response('{}'), { cors: undefined } as never, { traceHeader: 'x-trace' });
    assert.equal(noTrace.headers.get('x-trace'), null);
  });
});