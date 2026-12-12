/**
 * The read side of `/rpc/:name`: query-string routing, overload resolution,
 * argument coercion and the projection of the function's rows.
 *
 * Kept apart from `rpc.ts` (which owns the database call) so the HTTP-shaped
 * decisions are unit-testable without a database. Everything here mirrors
 * PostgREST v12: the source references point at the Haskell modules.
 */
import type { ComputedColumnMeta, FunctionMeta, SchemaCache } from '../db/schema.js';
import { isCaseInsensitive } from '../db/schema.js';
import { caseInsensitiveKeys, dialectFamily, type Dialect, type DbHandle } from '../db/knex.js';
import { AnygrestError } from '../errors.js';
import type { FilterNode, JsonPath, OrderNode, SelectNode } from '../query/ast.js';
import { parseOrder, parseQuery, parseSelect } from '../query/parser.js';
import { applyFilters, columnTypes, type ApplyFiltersOptions } from './filters.js';
import { assertIdentifier, columnType, computedExpression, jsonExpression } from './select.js';
import { applyOrderTerms, computedColumnAlias, computedEmbed, foldComputedJoin, joinJoinAlias, stripComputedColumns, stripUnrequested, type ComputedJoin } from './read.js';
import { rowSerializer } from './serialize.js';
import { validatedType } from './rpc-types.js';

// ---------------------------------------------------------------------------
// media types (`ApiRequest/Payload.hs:41-63`, `MediaType.hs:144-165`)
// ---------------------------------------------------------------------------

export type Media = 'json' | 'form' | 'text' | 'xml' | 'bytea' | 'other';

const JSON_TYPES = new Set(['application/json', 'application/vnd.pgrst.object+json']);

export function mediaOf(contentType: string | null | undefined): Media {
  const mime = (contentType ?? 'application/json').split(';')[0]!.trim().toLowerCase();
  if (mime === '' || JSON_TYPES.has(mime)) return 'json';
  if (mime === 'application/x-www-form-urlencoded') return 'form';
  if (mime === 'text/plain') return 'text';
  if (mime === 'text/xml' || mime === 'application/xml') return 'xml';
  if (mime === 'application/octet-stream') return 'bytea';
  return 'other';
}

// ---------------------------------------------------------------------------
// query string (`ApiRequest/QueryParams.hs:141-161`)
// ---------------------------------------------------------------------------

/** Parameters that are never function arguments. */
const RESERVED = new Set(['select', 'order', 'limit', 'offset', 'and', 'or', 'not.and', 'not.or', 'on_conflict', 'columns']);

/** `pOpExpr pSingleVal` — anything that starts with an operator and a dot. */
const FILTER_VALUE =
  /^(?:not\.)?(?:eq|neq|gt|gte|lt|lte|like|ilike|match|imatch|isdistinct|in|is|fts|plfts|phfts|wfts|cs|cd|ov|sl|sr|nxr|nxl|adj)(?:\([^()]*\))?\./i;
/** Text-search operators are never valid argument values (`QueryParams.hs:158-160`). */
const FTS_VALUE = /^(?:not\.)?(?:fts|plfts|phfts|wfts)(?:\([^()]*\))?\./i;

export interface RpcQuery {
  /** Arguments, last duplicate wins (`RpcSpec.hs:852`). */
  args: Map<string, string>;
  /** Every value of each repeated argument, for a variadic parameter. */
  variadic: Map<string, string[]>;
  /** `name::type` parameters: the type as written by the client. */
  suggested: Array<{ name: string; type: string }>;
  /** Argument names PostgREST reports (a sorted set, `Error.hs:253`). */
  keys: string[];
  /** Filter-looking parameters kept as arguments because a text search needs them. */
  ftsArgs: Set<string>;
  select: SelectNode[];
  selectExplicit: boolean;
  filters: FilterNode | null;
  orders: OrderNode[];
  /**
   * The parameters the result read plans (`Plan.hs` `readPlan`): the filter
   * parameters and the controls of embeds, without the routine's arguments.
   * A dotted filter (`clients.id=eq.1`) is a filter of that embed, not a column
   * of the call's derived table, so the read resolves it exactly as a table
   * read does. Present on a read (`GET`/`HEAD`) only.
   */
  readSearch?: URLSearchParams;
  limit?: number;
  offset?: number;
}

/**
 * Splits `/rpc/f?a=1&id=gt.2&select=id` into function arguments and result
 * controls. Every non-control parameter is an argument key, filter-shaped
 * value or not (`paramKeys = S.fromList $ fst <$> qsParams'`, `Plan.hs:238-241`);
 * a filter-shaped value is also planned as a filter of the result, which is
 * `pRequestFilter isRpcRead` on `GET`/`HEAD` and stays an argument on `POST`,
 * except for the text-search operators (`QueryParams.hs:158-160`).
 */
export function rpcQueryParameters(search: URLSearchParams, isRpcRead: boolean, schema: SchemaCache, name: string): RpcQuery {
  const args = new Map<string, string>();
  const variadic = new Map<string, string[]>();
  const ftsArgs = new Set<string>();
  const filterParams = new URLSearchParams();

  // `arg::type=value` names both the argument and the type to cast it to
  // (`Plan.hs:217`, PostgREST's explicit-cast syntax).
  const suggested: Array<{ name: string; type: string }> = [];
  for (const [rawKey, value] of search.entries()) {
    if (RESERVED.has(rawKey)) continue;
    const key = rawKey.toLowerCase();
    if (FTS_VALUE.test(value) || (isRpcRead && FILTER_VALUE.test(value))) {
      filterParams.append(rawKey, value);
      continue;
    }
    args.set(key, value);
    variadic.set(key, [...(variadic.get(key) ?? []), value]);

    const cast = rawKey.lastIndexOf('::');
    if (cast <= 0) continue;
    const type = validatedType(rawKey.slice(cast + 2));
    if (type !== null) suggested.push({ name: rawKey.slice(0, cast).toLowerCase(), type });
  }

  const keys = [...args.keys()].filter((key) => !ftsArgs.has(key)).sort();
  const selectParam = search.get('select');
  const selectExplicit = selectParam !== null && selectParam.trim() !== '' && selectParam.trim() !== '*';

  return {
    args,
    variadic,
    suggested,
    keys,
    ftsArgs,
    select: parseRpcSelect(selectParam),
    selectExplicit,
    filters: parseRpcFilters(filterParams),
    orders: parseRpcOrders(search.get('order')),
    ...(isRpcRead ? { readSearch: rpcReadSearch(search, filterParams) } : {}),
    ...(numberParam(search.get('limit'), 'limit') !== undefined ? { limit: numberParam(search.get('limit'), 'limit')! } : {}),
    ...(numberParam(search.get('offset'), 'offset') !== undefined ? { offset: numberParam(search.get('offset'), 'offset')! } : {}),
  };
}

/**
 * The parameters of the result's own read plan. The query string is split the
 * way `pRequestFilter isRpcRead` splits it: a filter-shaped value is a filter
 * of the result, and a dotted key names a control or a filter of the embed it
 * starts with (`clients.order`, `clients.id=eq.1`). Every other parameter is a
 * routine argument and never reaches the read, so an argument name is not read
 * as a column.
 */
function rpcReadSearch(search: URLSearchParams, filterParams: URLSearchParams): URLSearchParams {
  const read = new URLSearchParams();
  const select = search.get('select');
  if (select !== null) read.set('select', select);
  const filters = new Set<string>();
  for (const [key, value] of filterParams.entries()) {
    read.append(key, value);
    filters.add(key);
  }
  for (const [key, value] of search.entries()) {
    if (!key.includes('.') || filters.has(key)) continue;
    read.append(key, value);
  }
  return read;
}

function numberParam(value: string | null, name: string): number | undefined {
  if (value === null || value.trim() === '') return undefined;
  const number = Number(value);
  if (!Number.isInteger(number) || number < 0) {
    throw new AnygrestError(400, 'PGRST100', `failed to parse ${name} parameter: '${value}'`);
  }
  return number;
}

function rethrow(error: unknown): never {
  if (error instanceof AnygrestError) throw error;
  const parseError = error as { status?: number; code?: string; message?: string };
  throw new AnygrestError(
    parseError.status ?? 400,
    parseError.code ?? 'PGRST100',
    parseError.message ?? String(error),
  );
}

export function parseRpcSelect(selectParam: string | null): SelectNode[] {
  if (selectParam === null || selectParam.trim() === '' || selectParam.trim() === '*') {
    return [{ kind: 'column', column: '*', alias: '*' }];
  }
  try {
    return parseSelect(selectParam, {});
  } catch (error) {
    rethrow(error);
  }
}

export function parseRpcFilters(search: URLSearchParams): FilterNode | null {
  if ([...search.keys()].length === 0) return null;
  try {
    return parseQuery(search, {}).filters;
  } catch (error) {
    rethrow(error);
  }
}

export function parseRpcOrders(orderParam: string | null): OrderNode[] {
  if (!orderParam) return [];
  try {
    return parseOrder(orderParam);
  } catch (error) {
    rethrow(error);
  }
}

// ---------------------------------------------------------------------------
// body (`Payload.hs:60-63`)
// ---------------------------------------------------------------------------

export interface BodyArguments {
  named: Map<string, unknown>;
  raw: string | null;
  /** `true` when the body is a JSON object (or empty, which means `{}`). */
  isJsonObject: boolean;
  /** A form body, kept whole so a repeated key stays visible. */
  form?: URLSearchParams;
  /** Form-body parameters that filter the result instead of naming an argument. */
  filters?: FilterNode | null;
  /** `Prefer: params=single-object`: the body is the routine's single argument. */
  singleObject?: boolean;
}

/**
 * A form body takes the query-parameter encoding, so `a=eq.1` in it is a
 * filter on the result, exactly as on `GET`. A parameter that names a routine
 * argument stays an argument (a filter can never be passed as one, because
 * `pRequestFilter` runs before the routine is known from the body).
 */
function formFilters(form: Map<string, unknown>): FilterNode | null {
  const search = new URLSearchParams();
  for (const [key, value] of form) {
    if (typeof value === 'string' && FILTER_VALUE.test(value)) search.append(key, value);
  }
  return parseRpcFilters(search);
}

/** Parses a `POST` body into named arguments, per content type. */
export function bodyArguments(body: string | null, media: Media): BodyArguments {
  const empty: BodyArguments = { named: new Map(), raw: null, isJsonObject: false };
  if (body === null) return empty;
  if (media === 'form') {
    // PostgREST parses a form body as query parameters (`Payload.hs:60-61`),
    // then hands the filters to the call plan like the query string does.
    const form = lastWins(new URLSearchParams(body));
    return {
      named: form,
      raw: body,
      isJsonObject: false,
      filters: formFilters(form),
      form: new URLSearchParams(body),
    };
  }
  if (media === 'json') {
    const text = body.trim();
    if (text === '') return { named: new Map(), raw: body, isJsonObject: true };
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      // PostgREST drops the parser message for a generic one (`Payload.hs:59-60`).
      throw new AnygrestError(400, 'PGRST102', 'Empty or invalid json');
    }
    if (Array.isArray(value)) {
      // Only the first object of an array payload is used (`RpcSpec.hs:966`).
      const first = value[0];
      if (isPlainObject(first)) return { named: lowerKeys(first), raw: body, isJsonObject: true };
      return { named: new Map(), raw: body, isJsonObject: false };
    }
    if (isPlainObject(value)) return { named: lowerKeys(value), raw: body, isJsonObject: true };
    return { named: new Map(), raw: body, isJsonObject: false };
  }
  return { named: new Map(), raw: body, isJsonObject: false };
}

function lastWins(search: URLSearchParams): Map<string, unknown> {
  const map = new Map<string, unknown>();
  for (const [key, value] of search.entries()) map.set(key, value);
  return map;
}

function lowerKeys(value: Record<string, unknown>): Map<string, unknown> {
  const map = new Map<string, unknown>();
  for (const [key, entry] of Object.entries(value)) map.set(key.toLowerCase(), entry);
  return map;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** What the query string and body of one request contribute. */
export interface RpcArguments {
  query: RpcQuery;
  body: BodyArguments;
  media: Media;
  method: string;
  /** `Prefer: params=single-object`, read from the request's preferences. */
  singleObject?: boolean;
  /**
   * The keys `findProc` matches on, when the caller knows them: the `?columns=`
   * list of an invoke and the query-string keys of a read (`Plan.hs:217-241`).
   */
  argumentKeys?: string[];
}

/** The argument set of a plain `GET` (no body). */
export function matchQueryString(search: URLSearchParams, schema: SchemaCache, name: string): RpcArguments {
  return {
    query: rpcQueryParameters(search, true, schema, name),
    body: { named: new Map(), raw: null, isJsonObject: false },
    media: 'json',
    method: 'GET',
  };
}

// ---------------------------------------------------------------------------
// overload resolution (`Plan.hs:276-327`)
// ---------------------------------------------------------------------------

export interface ProcMatch {
  fn: FunctionMeta;
  /** The parameter the single unnamed-argument fallback supplies. */
  unnamed?: FunctionMeta['arguments'][number];
  /**
   * The parameters in the routine's declared order, as the catalogue reports
   * them. `fn.arguments` may have been reordered to the request's argument
   * order so a named call pairs every name with its own type; a positional
   * call (CockroachDB) must use the catalogue order instead.
   */
  declared?: FunctionMeta['arguments'];
  /**
   * The declared spelling of each parameter, in `proargnames` order. The request
   * names a parameter lower-case, but a quoted one (`"fullName"`) only matches
   * the routine under that spelling (`pgFmtIdent (ppName a)`,
   * `QueryBuilder.hs:229`).
   */
  rawDeclared?: FunctionMeta['rawArgumentNames'];
  /** Named argument values, keyed by the lower-case parameter name. */
  named: Map<string, unknown>;
  /** `true` when the values came from a JSON body (unpacked with json_to_record). */
  jsonBody: boolean;
  /** A single unnamed argument supplied as raw text (text/xml/bytea bodies). */
  raw?: string;
  /** Every value of the variadic argument, in order (`K2`). */
  variadicValues?: unknown[];
}

export function functionCandidates(schema: SchemaCache, name: string): FunctionMeta[] {
  return schema.functionCandidates(name);
}

/**
 * `SchemaCache` pairs argument names with types positionally, but it collects
 * the names with `array_agg(x ORDER BY x)` (`db/schema.ts:344`), which
 * alphabetizes them, so `total(amount, at_date, tags, …)` arrives as
 * `at_date`→numeric. The name order is recovered from the value the request
 * supplied (`suggested`), and every other type is marked `unknown` so it is
 * bound without a cast and PostgreSQL infers it from the signature: a
 * declaration order cannot be derived from the cache, but a *name* whose
 * position is unknown can still be supplied by name. Requested as a
 * `schema.ts` fix (alphabetizing `array_agg` → a positional `proargnames`).
 */
export function realignArguments(
  fn: FunctionMeta,
  suggested: Array<{ name: string; type: string }> = [],
): FunctionMeta {
  const names = fn.arguments.map((argument) => argument.name);
  if (names.length < 2 || names.some((name) => name === null)) return fn;
  const ordered = [...names].every((name, index) => index === 0 || names[index - 1]! <= name!);
  if (ordered) return fn;
  return {
    ...fn,
    arguments: fn.arguments.map((argument, index) => ({
      name: argument.name,
      type: suggested[index]?.name === argument.name ? suggested[index]!.type : 'unknown',
    })),
  };
}

/**
 * `findProc`: matches the named-argument overloads first, then falls back to a
 * function with a single unnamed parameter of the body's media type.
 */
export function resolveFunction(
  schema: SchemaCache,
  name: string,
  args: RpcArguments,
  method: string,
): ProcMatch {
  const { query, body, media, singleObject } = args;
  // `findProc` (`Plan.hs:276-291`) partitions every routine of the name in
  // catalog order (`overloadedProcPartition`, a right fold) into the named-
  // argument matches and the single-unnamed-parameter fallbacks; the list it
  // reports for an ambiguity keeps that order.
  const candidates = schema.functionCandidates(name);
  const isInvokePost = method.toUpperCase() === 'POST';
  // `paramKeys` (`Plan.hs:217-241`): the `?columns=` list of an invoke or the
  // query-string keys of a read, and on top of them the JSON body's keys
  // (`QueryParams.hs:141-161`). A form body's key is its argument name and is
  // already among the query-string keys PostgREST parses it into
  // (`Payload.hs:60-61`).
  const keys = new Set<string>(args.argumentKeys ?? query.keys);
  if (body.isJsonObject) for (const key of body.named.keys()) keys.add(key);

  const matched: FunctionMeta[] = [];
  const fallback: FunctionMeta[] = [];
  for (const candidate of candidates) {
    // `Prefer: params=single-object` makes the whole JSON body one argument,
    // so the named-argument match is tried with an empty key set: only a
    // routine that takes exactly one parameter can answer it
    // (`Plan.hs:276-291`, `Preferences.hs:196-201`).
    if (singleObject === true) {
      if (matchesSingleObject(candidate)) matched.push(candidate);
      continue;
    }
    if (matchesParams(candidate, keys, hasRawBody(media, isInvokePost))) matched.push(candidate);
    else if (hasSingleUnnamedParam(candidate, media, isInvokePost)) fallback.push(candidate);
  }

  // `findProc`: no named match falls back to the single unnamed parameter
  // function; one match wins, several are narrowed by the types PostgreSQL
  // would infer from the values, and what is left is ambiguous
  // (`Plan.hs:282-291`).
  const named = matched.length > 0;
  const pool = named ? matched : fallback;
  if (pool.length === 0) {
    throw noRpcError(schema, name, [...keys].sort(), { method, media }, candidates);
  }
  const narrowed = named && pool.length > 1 ? narrowByCasts(pool, args) : pool;
  const ordered = declareArguments(narrowed, args);
  if (ordered.length === 1) {
    const fn = ordered[0]!;
    // The catalogue's own spelling of every parameter, which a quoted name
    // (`"fullName"`) keeps (`rawArgumentNames`).
    const rawDeclared = fn.rawArgumentNames ?? pool[0]!.rawArgumentNames;
    if (matched.length === 0)
      return {
        fn,
        unnamed: fn.arguments[0],
        named: new Map(),
        jsonBody: false,
        raw: body.raw ?? '',
        ...(rawDeclared ? { rawDeclared } : {}),
      };
    const match = assemble(fn, query, body);
    // A positional call needs the declaration order; `declareArguments` has
    // left `pool`'s candidate untouched.
    return { ...match, declared: narrowed[0]!.arguments, ...(rawDeclared ? { rawDeclared } : {}) };
  }
  throw ambiguous(schema.schema, name, ordered);
}

/**
 * `overloaded_same_args(arg => integer)`, `(arg => xml)` and `(arg => text,
 * num => integer)` all take `arg`, so PostgreSQL would pick the one whose type
 * the `unknown` literal `'value'` converts to without ambiguity. The explicit
 * cast of `arg::text=value` (`Plan.hs:217`, PostgREST's syntax) is what the
 * caller says; without one the literal is `text`, which no overload of that
 * name accepts, so none is chosen (`RpcSpec.hs:327-339`).
 */
function narrowByCasts(matches: FunctionMeta[], args: RpcArguments): FunctionMeta[] {
  const casts = new Map<string, string>();
  for (const suggestion of args.query.suggested) casts.set(suggestion.name, suggestion.type.toLowerCase());
  if (args.body.isJsonObject) {
    for (const [key, value] of args.body.named) {
      const kind = jsonTypeOf(value);
      if (kind !== '') casts.set(key, kind);
    }
  }
  for (const [key] of args.query.args) if (!casts.has(key)) casts.set(key, 'text');
  if (casts.size === 0) return matches;
  const compatible = matches.filter((fn) =>
    [...casts].every(([name, kind]) => {
      const param = fn.arguments.find((argument) => argument.name === name);
      if (!param) return false;
      const type = (validatedType(param.type) ?? '').toLowerCase();
      return type === '' || typeAccepts(type, kind);
    }),
  );
  return compatible.length > 0 ? compatible : matches;
}

/**
 * Puts the cache's alphabetized parameter names back into declaration order
 * (`pg_proc` keeps them positionally; the cache aggregates them `ORDER BY x`),
 * so a call binds `num := …, str := …` the way the routine declared them and a
 * quoted name (`"fullName"`) is passed as written. The declared order is only
 * known when the request names every parameter.
 */
function declareArguments(candidates: FunctionMeta[], args: RpcArguments): FunctionMeta[] {
  return candidates.map((fn) => {
    const ordered = declaredOrder([fn], [...args.query.args.keys(), ...args.body.named.keys()])[0]!;
    return realignArguments(ordered, args.query.suggested);
  });
}

/**
 * `matchesParams` (`Plan.hs:316-325`): a routine with no parameter answers only
 * a call with no argument; one with parameters answers when every argument it
 * requires is named and no argument is unknown. The arguments with a default
 * may be given or omitted, and PostgREST never ignores an argument it does not
 * know (`RpcSpec.hs:299-310`).
 */
/**
 * `params=single-object` (`Plan.hs:276-291` with `PreferSingleObjectParameter`):
 * the body is bound to a routine that declares exactly one parameter, whatever
 * its type. A routine with several parameters cannot take it, since there is no
 * name to bind the object to.
 */
function matchesSingleObject(fn: FunctionMeta): boolean {
  return fn.arguments.length === 1;
}

function matchesParams(fn: FunctionMeta, keys: Set<string>, bodyMedia: boolean): boolean {
  const params = fn.arguments;
  if (params.length === 0) {
    // `isInvPost && contentMediaType elem [octet-stream, text, xml]` belongs to
    // the single unnamed parameter fallback, not to a parameterless routine.
    return keys.size === 0 && !bodyMedia;
  }
  const named = params.filter((param) => param.name !== null);
  if (named.length !== params.length) return false;
  const known = new Set(named.map((param) => param.name!));
  for (const key of keys) if (!known.has(key)) return false;
  // The required ones are the leading `requiredCount` (a default is only
  // allowed on a trailing parameter).
  for (const required of named.slice(0, Math.max(fn.requiredCount, 0))) {
    if (!keys.has(required.name!)) return false;
  }
  return true;
}

/**
 * Puts the cache's (alphabetized) parameter names back into declaration order
 * when the request named every parameter in the signature (a JSON object's
 * keys keep the order they were written in, which is usually the declaration
 * order). Only then is the positional name→type pairing of the cache right;
 * otherwise the declaration order is unknowable from the cache, and the
 * cache's types are dropped as a unit (`realignArguments`).
 */
function declaredOrder(candidates: FunctionMeta[], keys: string[]): FunctionMeta[] {
  return candidates.map((fn) => {
    const names = fn.arguments.map((argument) => argument.name);
    if (names.length !== keys.length || names.some((name) => name === null)) return fn;
    const sorted = [...names].sort();
    if (keys.length !== new Set(keys).size) return fn;
    const wanted = [...keys].sort();
    let ordered = false;
    for (let index = 0; index < wanted.length; index += 1) {
      if (wanted[index] !== sorted[index]) return fn;
      if (keys[index] !== sorted[index]) ordered = true;
    }
    if (!ordered) return fn;
    return {
      ...fn,
      arguments: keys.map((key, index) => ({ name: key, type: fn.arguments[index]!.type })),
    };
  });
}

/**
 * The PostgreSQL family a JSON value converts to: a string is a `text` literal,
 * a number an `integer`/`numeric` one, and an object or array a `json` one,
 * which is what `typeAccepts` is asked about.
 */
function jsonTypeOf(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'boolean') return 'boolean';
  if (typeof value === 'number') return Number.isInteger(value) ? 'integer' : 'numeric';
  if (typeof value === 'string') return 'text';
  return 'json';
}

function typeAccepts(type: string, kind: string): boolean {
  const base = type.replace(/\[\d*\]/g, '').replace(/\(.*\)$/, '').trim();
  switch (kind) {
    case 'text':
      return ['text', 'character varying', 'varchar', 'character', 'char', 'name', 'json', 'jsonb'].includes(base);
    case 'integer':
      return ['integer', 'int', 'int4', 'bigint', 'int8', 'smallint', 'int2', 'numeric', 'decimal', 'real', 'float4', 'double precision', 'float8', 'text'].includes(base);
    case 'numeric':
      return ['numeric', 'decimal', 'real', 'float4', 'double precision', 'float8', 'integer', 'int4', 'bigint', 'int8', 'smallint', 'int2', 'text'].includes(base);
    case 'boolean':
      return base === 'boolean' || base === 'bool' || base === 'text';
    case 'json':
      return base === 'json' || base === 'jsonb' || base === 'text';
    default:
      return true;
  }
}

function hasSingleUnnamedParam(fn: FunctionMeta, media: Media, isInvokePost: boolean): boolean {
  if (!isInvokePost) return false;
  if (fn.arguments.length !== 1) return false;
  const param = fn.arguments[0]!;
  if (param.name !== null) return false;
  const type = (param.type ?? '').toLowerCase();
  switch (media) {
    case 'json':
      return type === 'json' || type === 'jsonb';
    case 'text':
      return type === 'text';
    case 'xml':
      return type === 'xml';
    case 'bytea':
      return type === 'bytea';
    default:
      return false;
  }
}

/**
 * `isInvPost && contentMediaType elem [octet-stream, text, xml]` of
 * `matchesParams` (`Plan.hs:319`): a `POST` whose body is the routine's own
 * value instead of JSON or a form cannot call a parameterless routine.
 */
function hasRawBody(media: Media, isInvokePost: boolean): boolean {
  return isInvokePost && (media === 'text' || media === 'xml' || media === 'bytea');
}

function assemble(fn: FunctionMeta, query: RpcQuery, body: BodyArguments): ProcMatch {
  // `params=single-object`: the JSON document is the value of the routine's
  // only parameter, named or not (`Plan.hs` `ProcSingleObjectParameter`).
  if (body.singleObject === true && body.isJsonObject && fn.arguments.length === 1) {
    const only = fn.arguments[0]!;
    return {
      fn,
      named: new Map(only.name === null ? [] : [[only.name, body.raw === null ? {} : JSON.parse(body.raw)]]),
      jsonBody: true,
    };
  }
  const named = new Map<string, unknown>();
  for (const param of fn.arguments) {
    if (param.name === null) continue;
    if (body.named.has(param.name)) named.set(param.name, body.named.get(param.name));
    else if (query.args.has(param.name)) named.set(param.name, query.args.get(param.name));
  }
  // A form body takes the query-parameter encoding, so a repeated key (a
  // `VARIADIC` call: `v=hi&v=there`) repeats like the query string does
  // (`Payload.hs:60-61` parses it as query parameters).
  const variadic = variadicParam(fn);
  const formValues =
    variadic && variadic.name !== null && body.form ? body.form.getAll(variadic.name) : undefined;
  // A repeated argument keeps its last value (`Map`), but a variadic one takes
  // every value (PostgREST repeats the parameter for each).
  const variadicValues =
    variadic && variadic.name !== null && query.variadic.has(variadic.name)
      ? [...query.variadic.get(variadic.name)!]
      : formValues !== undefined && formValues.length > 0
        ? formValues
        : undefined;
  return { fn, named, jsonBody: body.isJsonObject, ...(variadicValues ? { variadicValues } : {}) };
}

export function ambiguous(schemaName: string, name: string, overloads: FunctionMeta[]): AnygrestError {
  // `Error.hs:256`: `pdSchema <> "." <> pdName <> "(" <> params <> ")"`.
  const signatures = overloads
    .map(
      (fn) =>
        `${schemaName}.${name}(${fn.arguments
          .map((argument, index) => `${fn.rawArgumentNames?.[index] ?? argument.name ?? ''} => ${argument.type}`)
          .join(', ')})`,
    )
    .join(', ');
  return new AnygrestError(
    300,
    'PGRST203',
    'Could not choose the best candidate function between: ' + signatures,
    null,
    'Try renaming the parameters or the function itself in the database so function overloading can be resolved',
  );
}

// ---------------------------------------------------------------------------
// errors (`Error.hs:249-292`)
// ---------------------------------------------------------------------------

export function noRpcError(
  schema: SchemaCache,
  name: string,
  argumentKeys: string[],
  shape: { method: string; media: Media },
  allCandidates: FunctionMeta[],
): AnygrestError {
  const isInvokePost = shape.method.toUpperCase() === 'POST';
  const onlySingleParams =
    isInvokePost && (shape.media === 'text' || shape.media === 'xml' || shape.media === 'bytea');
  const func = `${schema.schema}.${name}`;
  const prms = argumentKeys.join(', ');
  const prmsMsg = argumentKeys.length === 0 ? ' without parameters' : `(${prms})`;
  const message = `Could not find the function ${func}${onlySingleParams ? '' : prmsMsg} in the schema cache`;

  let searched: string;
  if (isInvokePost && shape.media === 'text') searched = ' with a single unnamed text parameter';
  else if (isInvokePost && shape.media === 'xml') searched = ' with a single unnamed xml parameter';
  else if (isInvokePost && shape.media === 'bytea') searched = ' with a single unnamed bytea parameter';
  else if (isInvokePost && shape.media === 'json') {
    searched =
      (argumentKeys.length === 0
        ? ' without parameters'
        : ` with parameter${argumentKeys.length > 1 ? 's ' : ' '}${prms}`) +
      ' or with a single unnamed json/jsonb parameter';
  } else {
    searched = argumentKeys.length === 0 ? ' without parameters' : ` with parameter${argumentKeys.length > 1 ? 's ' : ' '}${prms}`;
  }
  const details = `Searched for the function ${func}${searched}, but no matches were found in the schema cache.`;
  const hint = onlySingleParams ? null : rpcHint(schema, name, argumentKeys, allCandidates);
  return new AnygrestError(404, 'PGRST202', message, details, hint);
}

/** `noRpcHint` (`Error.hs:375-388`) with a bigram similarity as the fuzzy set. */
export function rpcHint(
  schema: SchemaCache,
  name: string,
  argumentKeys: string[],
  allCandidates: FunctionMeta[],
): string | null {
  if (allCandidates.length === 0) {
    const names = [...schema.functions.keys()].filter((candidate) => candidate !== name);
    const suggestion = closest(name, names, 0.75);
    return suggestion ? `Perhaps you meant to call the function ${schema.schema}.${suggestion}` : null;
  }
  if (argumentKeys.length === 0) return null;
  const groups = allCandidates
    .filter((fn) => fn.arguments.every((argument) => argument.name !== null))
    .map((fn) => `(${fn.arguments.map((argument) => argument.name!).sort().join(', ')})`);
  const suggestion = closest(`(${[...argumentKeys].sort().join(', ')})`, groups, 0.33);
  return suggestion ? `Perhaps you meant to call the function ${schema.schema}.${name}${suggestion}` : null;
}

function closest(needle: string, candidates: string[], minScore: number): string | null {
  let best: string | null = null;
  let bestScore = minScore;
  for (const candidate of candidates) {
    const score = similarity(needle.toLowerCase(), candidate.toLowerCase());
    if (score > bestScore) {
      best = candidate;
      bestScore = score;
    }
  }
  return best;
}

/** Sørensen–Dice over character bigrams (what a fuzzy set approximates). */
function similarity(a: string, b: string): number {
  if (a === b) return 1;
  const grams = (value: string): Map<string, number> => {
    const out = new Map<string, number>();
    for (let index = 0; index < value.length - 1; index += 1) {
      const gram = value.slice(index, index + 2);
      out.set(gram, (out.get(gram) ?? 0) + 1);
    }
    return out;
  };
  const left = grams(a);
  const right = grams(b);
  const total = (map: Map<string, number>): number => [...map.values()].reduce((sum, value) => sum + value, 0);
  if (total(left) === 0 || total(right) === 0) return 0;
  let shared = 0;
  for (const [gram, count] of left) shared += Math.min(count, right.get(gram) ?? 0);
  return (2 * shared) / (total(left) + total(right));
}

// ---------------------------------------------------------------------------
// projection over the call result (K4)
// ---------------------------------------------------------------------------

export interface ProjectionItem {
  column: string;
  as: string;
  /** `true` when the column is read with `row_to_json(…) ->> 'column'`. */
  single: boolean;
  /**
   * The aggregate this item computes over `column`, or `undefined` for a plain
   * projection. `count` over an empty column is `count(*)`.
   */
  aggregate?: string;
  /** A `SETOF <scalar>` call aliased as `pgrst_scalar`: one column already. */
  scalar: boolean;
  /** The JSON path a selected column is read through (`val->r`). */
  jsonPath?: JsonPath;
  /** The cast the request applies to the value (`val->>i::integer`). */
  cast?: string;
  /**
   * The function behind a computed column of the returned row type
   * (`/rpc/search?select=id,always_true`, `QuerySpec.hs:888-892`): applied to
   * the derived table's row (`"always_true"("anygrest_rpc")`).
   */
  computed?: ComputedColumnMeta;
  /**
   * The relation whose row type the computed column's function takes, which
   * the derived row is cast to. An overloaded function is ambiguous without
   * it, so PostgREST casts the same way for `/rpc`
   * (`QueryBuilder.hs:312-315`).
   */
  computedRowType?: string;
}

/** The derived-table alias the call result is read under (`readCall`). */
export const RPC_TABLE = 'anygrest_rpc';

/** The `count(*) over ()` column a singular call's page carries. */
const TOTAL_COLUMN = 'pgrst_total';

/**
 * The name of the body's one row in a body-sourced call: a `WITH` entry of the
 * call's derived table, which the call's `LATERAL` reference reads its
 * arguments from (`QueryBuilder.hs` `callProc`).
 */
const BODY_TABLE = 'pgrst_payload';

/**
 * The fields of a PostgreSQL composite in its text form (`(1,"Windows 7",1)`),
 * named in the order of the call's return type. A quoted field is the value
 * itself (`""` unescapes to `"`), an unquoted empty one is `null`.
 */
function decodeComposite(text: unknown, columns: ReadonlyArray<{ name: string }>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (typeof text !== 'string' || text.length < 2 || !text.startsWith('(')) return out;
  const fields: Array<string | null> = [];
  let value = '';
  let quoted = false;
  for (let index = 1; index < text.length - 1; index++) {
    const char = text[index]!;
    if (quoted) {
      if (char === '\\') value += text[++index] ?? '';
      else if (char === '"') quoted = false;
      else value += char;
    } else if (char === '"') {
      quoted = true;
    } else if (char === ',') {
      fields.push(value === '' ? null : value);
      value = '';
    } else {
      value += char;
    }
  }
  fields.push(value === '' ? null : value);
  for (const [index, column] of columns.entries()) out[column.name] = fields[index] ?? null;
  return out;
}

/**
 * The columns a result `select` projects over the derived table. Throws the
 * PostgREST `42703` body for an unknown column, and a `400` when the function
 * does not return rows to project from.
 */
export function rpcProjection(
  table:
    | {
        name: string;
        columns: Array<{ name: string; dataType?: string }>;
        computedColumns?: ComputedColumnMeta[];
        /** The columns have no names of their own (`RETURNS SETOF record`). */
        unnamed?: boolean;
      }
    | undefined,
  select: SelectNode[],
  /** The schema cache, to find the computed columns of the return type. */
  schema?: Pick<SchemaCache, 'table'>,
  /** `anygrest_rpc` for a derived table, `pgrst_call` for the call's row itself. */
  alias: string = RPC_TABLE,
  /** The engine, whose catalog may spell a column differently from the request. */
  dialect?: string,
): ProjectionItem[] {
  const wantsAll = select.length === 0 || select.some((node) => node.kind === 'column' && node.column === '*');
  if (wantsAll) return [];
  if (!table) {
    throw new AnygrestError(
      400,
      'PGRST102',
      'Cannot select columns of a function that does not return a set of rows',
    );
  }
  const columns = new Set(table.columns.map((column) => column.name));
  // Oracle reports an unquoted column upper-case, and MySQL/SQL Server compare
  // identifiers without regard to case, so `select=id` is the stored `ID`
  // (`resolveTableFieldName` looks a column up the way the engine does).
  const looseCase = isCaseInsensitive(dialect ?? '');
  const storedName = (name: string): string | undefined =>
    columns.has(name)
      ? name
      : looseCase
        ? table.columns.find((column) => column.name.toLowerCase() === name.toLowerCase())?.name
        : undefined;
  // The computed columns of the *return type* — the relation the call's rows
  // have the type of (`QuerySpec.hs:888-896`), looked up in the schema cache,
  // never the column list of the derived table the call is read from.
  const computed = computedColumnsOf(table, schema);
  const items: ProjectionItem[] = [];
  // A set-returning routine whose columns have no names (`RETURNS SETOF record`
  // without OUT parameters) sends one value per column, keyed by its number
  // (`asJsonF` over `to_json(ROW(...))`): `select=*` reads the derived table's
  // own columns, whose names the catalogue invented.
  if (table.unnamed === true) {
    const wanted = select.filter((node) => node.kind === 'column' && node.column !== '*');
    if (wanted.length === 0) {
      return table.columns.map((column, index) => ({
        column: column.name,
        as: String(index + 1),
        single: true,
        scalar: true,
      }));
    }
    for (const node of wanted) {
      if (node.kind !== 'column' || node.column === '*') continue;
      items.push({ column: node.column, as: node.alias || node.column, single: true, scalar: true });
    }
    return items;
  }
  for (const node of select) {
    if (node.kind !== 'column' || node.column === '*') continue;
    const stored = storedName(node.column);
    if (stored === undefined) {
      // `resolveTableFieldName` (`Plan.hs:336-344`): the name is looked up
      // whole in the row type's columns; a name with a `.` is a function that
      // takes the row type as its argument (`text_search_vector`), which the
      // projection calls on the derived row.
      const wanted = node.qualifiedName ?? node.column;
      const match = computed.find((entry) => entry.name === wanted);
      if (!match) {
        throw new AnygrestError(400, '42703', `column ${table.name}.${node.column} does not exist`);
      }
      items.push({
        column: wanted,
        as: node.alias || wanted,
        single: false,
        scalar: false,
        computed: match,
        computedRowType: `${alias}::${table.name}`,
      });
      continue;
    }
    items.push({
      column: stored,
      as: node.alias || node.column,
      single: false,
      ...(node.aggregate ? { aggregate: node.aggregate } : {}),
      scalar: table.columns.length === 1 && table.columns[0]!.name === stored,
      ...(node.jsonPath ? { jsonPath: node.jsonPath } : {}),
      ...(node.cast ? { cast: node.cast } : {}),
    });
  }
  return items;
}

/**
 * The computed columns of the relation a call's rows have the type of. The
 * scalar table a `SETOF <scalar>` call is read as has no computed columns; an
 * unexposed relation has no entry either.
 */
function computedColumnsOf(
  table: { name: string; computedColumns?: ComputedColumnMeta[] },
  schema: Pick<SchemaCache, 'table'> | undefined,
): ComputedColumnMeta[] {
  if (table.computedColumns) return table.computedColumns;
  // An unexposed relation (a `record` return type included) has no entry.
  return schema?.table(table.name)?.computedColumns ?? [];
}



// ---------------------------------------------------------------------------
// argument values (`QueryBuilder.hs:226-238`)
// ---------------------------------------------------------------------------

/**
 * How an argument value is bound: PostgREST binds the raw text as `unknown`
 * and lets the `::type` cast parse it. Arrays are sent as a PostgreSQL array
 * literal, JSON values as their JSON text.
 */
export function argumentBinding(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) return arrayLiteral(value.map((item) => String(item)));
  return JSON.stringify(value);
}

function arrayLiteral(values: string[]): string {
  const escaped = values.map((value) => `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`);
  return `{${escaped.join(',')}}`;
}

/**
 * The value of a `VARIADIC` parameter. PostgREST repeats the parameter name
 * for each value, which is the same as passing one array, so the values are
 * collected into an array literal (Text is bound as a real `text[]` there).
 */
export function variadicBinding(values: unknown[]): unknown {
  // A single array value is passed through as it was written (`{a,b}` or JSON).
  if (values.length === 1 && Array.isArray(values[0])) return argumentBinding(values[0]!);
  const entries = values.map((value) => String(value));
  return arrayLiteral(entries);
}

// ---------------------------------------------------------------------------
// the call itself (K1) and the read over its result (K4)
// ---------------------------------------------------------------------------

/** `public.<name>` — the name PostgREST reports and calls because of `search_path`. */
export function scriptName(schema: string, name: string, _args: FunctionMeta['arguments'] = []): string {
  return `${schema}.${name}`;
}

/**
 * The parameter of a routine that takes `VARIADIC` arguments
 * (`QueryBuilder.hs:229`). `schema.ts` reports the routine as variadic but not
 * which parameter is, so the last `array` parameter is taken; a variadic
 * parameter always has an array type and is conventionally last.
 */
export function variadicParam(fn: FunctionMeta): FunctionMeta['arguments'][number] | undefined {
  if (!fn.variadic) return undefined;
  const params = fn.arguments;
  for (let index = params.length - 1; index >= 0; index -= 1) {
    const type = (params[index]!.type ?? '').trim().toLowerCase();
    if (type.endsWith(']')) return params[index]!;
  }
  return undefined;
}

/** The validated type of an argument, or `null` when it cannot be interpolated. */
export function typeOf(argument: FunctionMeta['arguments'][number]): string | null {
  return validatedType(argument.type);
}

interface BuiltCall {
  sql: string;
  bindings: unknown[];
}

/**
 * Builds `select * from <name>(…)` for the matched overload.
 *
 * Type text reaches the statement only through `validatedType`; an argument
 * whose type is not a plain PostgreSQL type name is bound without a cast and
 * PostgreSQL infers it from the function signature. A JSON body uses
 * `json_to_record` so array and json arguments keep their type
 * (`SqlFragment.hs:342-378`), because a bare `unknown` literal cannot be
 * inferred for them.
 */
export function buildCall(
  database: DbHandle,
  match: ProcMatch,
  schemaName: string,
  /** The `FROM` alias of the call (`pgrst_call`/`pgrst_scalar`); defaults to `t`. */
  alias = 't',
  /** `true` when the result is a single value: `SELECT (f(…)) AS t`. */
  value = false,
): BuiltCall {
  const { knex } = database;
  const fn = match.fn;
  const family = dialectFamily(database.dialect);
  // The PostgreSQL family resolves a routine through the transaction's
  // `search_path`, which the request context sets, so the served schema is
  // named explicitly (`QueryBuilder.hs:216-217`). The other engines have no
  // `search_path`: they qualify with the schema the catalogue reported, which
  // SQL Server needs anyway (a bracketed but unqualified routine cannot be
  // called in an expression) and which keeps Oracle independent of the
  // session's `CURRENT_SCHEMA`.
  const qualified = family === 'postgres' && schemaName !== '';
  const owner = qualified
    ? schemaName
    : fn.schema !== undefined && fn.schema !== ''
      ? fn.schema
      : undefined;
  const quote = (value: string): string => knex.client.wrapIdentifier(value, {}) as unknown as string;
  // An Oracle name that the catalogue spells lower-case was created quoted, and
  // `"add"` is a different routine from `"ADD"`; the client's `wrapIdentifier`
  // folds an unquoted Oracle identifier to upper case (`db/knex.ts`), so a
  // catalogue name is quoted verbatim instead.
  const quoteName = (value: string): string =>
    family === 'oracle' ? `"${value.replace(/"/g, '""')}"` : quote(value);
  const name = owner === undefined ? quoteName(fn.name) : `${quoteName(owner)}.${quoteName(fn.name)}`;
  /** The routine as the request would spell it, for error messages. */
  const routine = owner === undefined ? fn.name : `${owner}.${fn.name}`;
  // PostgreSQL has named arguments (`a := 1`); Redshift shares them. CockroachDB,
  // MySQL/MariaDB, SQL Server and Oracle take positional arguments only, so the
  // order comes from the catalogue's declaration, not from the request order
  // that `declareArguments` may have put `fn.arguments` in.
  const positional = family !== 'postgres' || database.dialect === 'cockroachdb';
  const params = positional ? (match.declared ?? fn.arguments) : fn.arguments;
  const variadic = positional ? undefined : variadicParam(fn);
  // `value` makes the statement one column holding the call's result, so a
  // composite/scalar survives the driver (no RowDescription otherwise).
  //
  // A PostgreSQL composite comes back as its text form (`(a,b)`), which is not
  // JSON; `to_jsonb` turns it into the object PostgREST sends. A plain scalar
  // is already the value the caller wants, so it is left alone.
  const from = quote(alias);
  /** The call's result, JSON-encoded when it is a PostgreSQL composite (see above). */
  const invoked = (props: string): string => {
    const call = `${name}(${props})`;
    // A `RETURNS record` names no columns, but it is a row value all the same:
    // the driver hands it back as its text form too, so it needs the same
    // `to_jsonb` (`RpcSpec.hs` "returns a record type").
    const rowValued = fn.composite || fn.returnsRecord === true;
    return family === 'postgres' && rowValued ? `to_jsonb(${call})` : call;
  };
  // Oracle's `SELECT` requires a `FROM`; `dual` is its one-row table.
  const fromClause = family === 'oracle' ? ' from dual' : '';
  const result = (props: string): string => {
    if (value) return `select (${invoked(props)}) as ${from}${fromClause}`;
    // A set-returning routine is read with `SELECT * FROM`; Oracle spells a
    // table function `TABLE(...)` and takes no `AS` before the alias.
    if (family === 'oracle') return `select * from table(${name}(${props})) ${from}`;
    return `select * from ${name}(${props}) as ${from}`;
  };
  const call = result;
  // A single unnamed argument (`QueryBuilder.hs:159-166`, `:202-204`).
  if (params.length === 1 && params[0]!.name === null) {
    const type = validatedType(params[0]!.type);
    const sqlType = family !== 'postgres' || type === null ? '' : `::${type}`;
    return { sql: call(`?${sqlType}`), bindings: [match.raw ?? ''] };
  }

  // A JSON body names its arguments; a query string names them by key. Both are
  // passed as written (`pgFmtIdent (ppName a)`, `QueryBuilder.hs:229`) so a
  // quoted parameter (`"fullName"`) reaches the routine with its spelling.
  const written = (param: FunctionMeta['arguments'][number]): string =>
    // `IN`-only positions come first in `proargnames` (`proargtypes`, then the
    // OUT/INOUT ones), so a routine with OUT parameters keeps the declared
    // spelling by position even though `fn.arguments` lists the input ones only.
    fn.rawArgumentNames?.[params.indexOf(param)] ?? param.name!;
  /**
   * The name PostgreSQL is given: the declared spelling of a quoted parameter
   * (`"fullName"`, `"SSN"`), and the lower-case name for every other. The name
   * is always quoted (`QueryBuilder.hs:229`, `pgFmtIdent (ppName a)`), because
   * a parameter may be spelled like a reserved word — `varchar`, `enum`,
   * `integer` — and an unquoted one is a syntax error in a named call
   * (`varchar := 'x'` is `syntax error at or near ":="`).
   */
  const supplied = params.filter((param) => param.name !== null && match.named.has(param.name));
  if (supplied.length === 0) {
    return { sql: call(''), bindings: [] };
  }

  // A JSON body keeps the value types PostgreSQL infers for json_to_record.
  // The other engines receive the values positionally (`match.named`), so the
  // body is unpacked by the branch below.
  if (family === 'postgres' && match.jsonBody) {
    const fields = params
      .filter((param) => param.name !== null && match.named.has(param.name) && validatedType(param.type) !== null)
      .map((param) => `${quote(param.name!)} ${validatedType(param.type)!}`);
    if (fields.length === params.length) {
      const named = (table: string): string =>
        params
          .map((param) =>
            positional
              ? `${table}.${quote(param.name!)}`
              : `${param === variadic ? 'variadic ' : ''}${quote(written(param))} := ${table}.${quote(param.name!)}`,
          )
          .join(', ');
      const json = jsonBodyText(match.named);
      const record = (table: string): string => `json_to_record(?::json) as ${table}(${fields.join(', ')})`;
      if (value) {
        return {
          sql: `select (${invoked(named('pgrst_body'))}) as ${from} from ${record('pgrst_body')}`,
          bindings: [json],
        };
      }
      // The call's row is the row PostgREST reads: its arguments are in scope
      // here for the `:=` reference, and a read that names an argument
      // (`getproject?select=id`) is answered from the call's own column.
      return {
        sql:
          `with ${BODY_TABLE} as (select * from ${record(BODY_TABLE)}) ` +
          `select ${from}.* from ${BODY_TABLE}, lateral ${name}(${named(BODY_TABLE)}) ${from}`,
        bindings: [json],
      };
    }
  }

  const args: string[] = [];
  const bindings: unknown[] = [];
  if (positional) {
    // A positional call can omit only a trailing run of parameters: there is
    // no way to skip one while supplying a later one. CockroachDB's catalogue
    // reports no defaults at all (`pronargdefaults` stays 0 for a routine that
    // declares one), so the schema cache already treats every parameter as
    // required and rejects an omission with `PGRST202`; this guard keeps the
    // statement honest for a cache that does report a default.
    let omitted: string | null = null;
    for (const param of params) {
      const given = param.name !== null && match.named.has(param.name);
      if (!given) {
        if (omitted === null) omitted = param.name ?? '(unnamed)';
        continue;
      }
      if (omitted !== null) {
        throw new AnygrestError(
          400,
          'PGRST100',
          `Cannot call ${routine} on ${engineLabel(database.dialect)}: parameter '${omitted}' is omitted but '${param.name}' follows it`,
          null,
          `${engineLabel(database.dialect)} has no named arguments, so only a trailing parameter with a default can be omitted`,
        );
      }
      // A positional call is untyped (PostgREST binds `unknown` literals); only
      // PostgreSQL needs the array literal's type, and its `::` syntax is not
      // shared by the other engines.
      const type = family === 'postgres' ? arrayType(param.type) : null;
      args.push(`?${type === null ? '' : `::${type}`}`);
      bindings.push(
        type === null ? argumentBinding(match.named.get(param.name!)) : arrayValue(match.named.get(param.name!)),
      );
    }
    return { sql: call(args.join(', ')), bindings };
  }
  for (const param of supplied) {
    // A data-type cast has been observed to make PostgreSQL's named-argument
    // lookup fail for a routine with several parameters, while the `unknown`
    // literal PostgREST binds is inferred from the signature (`:235-237`).
    // Only array types keep the cast (it has no such effect and an array
    // literal needs it), and a type that does not validate is never emitted.
    // A json/jsonb argument keeps it too: a JSON body carries a number or an
    // object, and an `unknown` literal of that text is taken as a string
    // (`test.variadic_param` answers `["1"]` for a body of `1`).
    const type = arrayType(param.type) ?? jsonType(param.type);
    const binding = type === null ? argumentBinding(match.named.get(param.name!)) : arrayValue(match.named.get(param.name!));
    // `VARIADIC` marks the argument, not the expression (`QueryBuilder.hs:229`
    // writes it before the parameter name): `v := variadic $1` is a syntax
    // error, `variadic v := $1` is not. A variadic parameter has an array type
    // already, so its literal is cast to that type (`v := $1::text[]`) rather
    // than to the element type a plain array argument gets.
    const variadicType = param === variadic ? validatedType(param.type) : null;
    const elementType = param === variadic ? null : type;
    args.push(
      `${param === variadic ? 'variadic ' : ''}${quote(written(param))} := ?${
        elementType === null ? '' : `::${elementType}`
      }${variadicType === null ? '' : `::${variadicType}`}`,
    );
    bindings.push(param === variadic ? variadicBinding(match.variadicValues ?? []) : binding);
  }
  return { sql: call(args.join(', ')), bindings };
}

/** `validatedType` when the type is an array, `null` otherwise. */
function arrayType(type: string | null | undefined): string | null {
  const value = validatedType(type);
  return value !== null && value.endsWith(']') ? value : null;
}

/** `validatedType` when the type is `json`/`jsonb`, `null` otherwise. */
function jsonType(type: string | null | undefined): string | null {
  const value = validatedType(type)?.toLowerCase();
  return value === 'json' || value === 'jsonb' ? value : null;
}

/** The engine's name as `PGRST100` messages spell it. */
function engineLabel(dialect: Dialect): string {
  switch (dialect) {
    case 'cockroachdb':
      return 'CockroachDB';
    case 'mysql':
      return 'MySQL';
    case 'mariadb':
      return 'MariaDB';
    case 'mssql':
      return 'SQL Server';
    case 'oracle':
      return 'Oracle';
    case 'redshift':
      return 'Redshift';
    default:
      return 'PostgreSQL';
  }
}

/** The JSON text of the arguments (the body itself, when it is one). */
function jsonBodyText(values: Map<string, unknown>): string {
  const object: Record<string, unknown> = {};
  for (const [key, value] of values) object[key] = value;
  return JSON.stringify(object);
}

/**
 * A value written for an array parameter. PostgREST wants a PostgreSQL array
 * literal (`encodeArg (Variadic v)`), but a JSON body naturally carries an
 * array, and a query string may carry either; both are accepted.
 */
export function arrayValue(value: unknown): unknown {
  if (Array.isArray(value)) return argumentBinding(value);
  if (typeof value === 'string' && value.trim().startsWith('[')) {
    try {
      const parsed: unknown = JSON.parse(value);
      if (Array.isArray(parsed)) return argumentBinding(parsed);
    } catch {
      // Not JSON: taken as an array literal, as the engine expects.
    }
  }
  return value;
}

export interface RpcReadOptions {
  select: SelectNode[];
  filters: FilterNode | null;
  orders: OrderNode[];
  limit?: number;
  offset?: number;
  count?: 'exact' | 'planned' | 'estimated';
  /** `true` when the function returns at most one row. */
  single: boolean;
}

export interface RpcReadResult {
  rows: Record<string, unknown>[];
  count: number | null;
  /** Every row the filters select, whatever the request's `limit` (a singular bound). */
  total: number;
}

/**
 * The `columnType` and computed columns of an RPC result, for the `(any)` /
 * `(all)` quantifiers and for filters written on a computed column.
 *
 * The result is read from `(<call>) as anygrest_rpc`, a derived table: its
 * columns carry no catalogue type, and the row a computed column's function is
 * called on is the derived table's row, so the function is written as
 * `func(anygrest_rpc::t)` — the cast PostgREST adds for the same reason
 * (`QueryBuilder.hs:312-315`).
 */
function rpcFilterOptions(
  table:
    | {
        name: string;
        columns: Array<{ name: string; dataType?: string; baseType?: string }>;
        computedColumns?: ComputedColumnMeta[];
        singleObject?: boolean;
      }
    | undefined,
  schema?: Pick<SchemaCache, 'table'>,
): Pick<ApplyFiltersOptions, 'columns' | 'columnType' | 'computedColumn' | 'table'> {
  if (!table) return {};
  // The computed columns of the return type, as `rpcProjection` finds them.
  const computed = computedColumnsOf(table, schema);
  // A call's row is read from a derived table named `RPC_TABLE`, except an
  // OUT/INOUT row, which is the call's own `pgrst_call` (`readCall`).
  const alias = table.singleObject === true ? 'pgrst_call' : RPC_TABLE;
  return {
    columns: columnTypes(table.columns.map((column) => ({ ...column, dataType: column.dataType ?? '' }))),
    columnType: columnType(table),
    table: { name: alias },
    computedColumn: (column: string) => {
      if (table.columns.some((stored) => stored.name === column)) return undefined;
      const match = computed.find((entry) => entry.name === column);
      return match ? { ...match, table: `${alias}::${table.name}` } : undefined;
    },
  };
}

/** Runs the call wrapped in a derived table and applies the read controls. */
export async function readCall(
  database: DbHandle,
  call: BuiltCall,
  options: RpcReadOptions,
  table?: {
    name: string;
    columns: Array<{ name: string; dataType?: string; baseType?: string }>;
    setReturning?: boolean;
    /** The call results in a single object (a composite or an OUT/INOUT row). */
    singleObject?: boolean;
    /** The columns have no names of their own (`RETURNS SETOF record`). */
    unnamed?: boolean;
  },
  /** The schema cache, for the computed columns and relationships of the return type. */
  schema?: SchemaCache,
): Promise<RpcReadResult> {
  const { knex } = database;
  // A single object (an OUT/INOUT row) is the call's own row (`pgrst_call`); every
  // other result is read from the derived table `anygrest_rpc` (`QueryBuilder.hs:196`).
  const alias = table?.singleObject === true ? 'pgrst_call' : RPC_TABLE;
  // Oracle takes no `AS` before a table alias.
  const asAlias = dialectFamily(database.dialect) === 'oracle' ? '??' : 'as ??';
  // A body-sourced call reads its own row, named by the `LATERAL` alias, which
  // is the row PostgREST's `pgrst_source` holds: the JSON body supplies the
  // arguments, not extra columns of the result.
  const inner = call.sql;
  const source = table?.singleObject === true
    ? knex.raw(`(${inner})`, call.bindings as import('knex').Knex.RawBinding[])
    : knex.raw(`(${inner}) ${asAlias}`, [...(call.bindings as import('knex').Knex.RawBinding[]), alias]);
  const readOptions = { dialect: database.dialect, knex, ...rpcFilterOptions(table, schema) };

  // A computed relationship the result selects is joined exactly as a table's
  // own read joins it (`computedEmbed`), over the relationship of the return
  // type: the call takes the row the function produced, which is the derived
  // table's row cast to that type.
  const computedJoins: ComputedJoin[] = [];
  const rowType = table ? schema?.table(table.name) : undefined;
  if (rowType && schema && table?.singleObject !== true) {
    for (const node of options.select) {
      if (node.kind !== 'relation') continue;
      const join = computedEmbed(schema, rowType, node, database);
      if (join) computedJoins.push(join);
    }
  }

  let count: number | null = null;
  if (options.count) count = await countCallRows(database, source, options.filters, readOptions);
  const projection = rpcProjection(table, options.select, schema, alias, database.dialect);
  const qb = knex.from(source);
  if (projection.length === 0) qb.select('*');
  else for (const item of projection) qb.select(selectionOf(knex, item, table?.name ?? alias, table?.columns.find((column) => column.name === item.column)?.dataType));
  // A singular request is answered from a page of at most two rows, so the
  // total of the whole set is counted in the same statement: PostgREST's count
  // over `pgrst_source` (`Query/SqlFragment.hs` `countF`), which is what the
  // `406` reports when the row set is not exactly one
  // (`SingularSpec.hs` "fails for multiple rows" expects all 5, not the 2 the
  // page holds). A call that results in a single object is the call's own row
  // (`pgrst_call`), read as one row already.
  const windowTotal = options.single === true && table?.singleObject !== true;
  const oneRow = options.single === true || table?.singleObject === true;
  if (windowTotal && !projection.some((item) => item.aggregate)) {
    qb.select(knex.raw('count(*) over () as ??', [TOTAL_COLUMN]));
  }

  // A select carrying an aggregate over the call's rows is a grouped read, like
  // the same select on a table (`Query/SqlFragment.hs` `pgFmtGroup`).
  const grouping = projection.filter((item) => !item.aggregate).map((item) => item.column);
  if (projection.some((item) => item.aggregate) && grouping.length > 0) qb.groupBy(grouping);

  // A singular request must see at most one row (`RpcSpec.hs:1150-1160`); the
  // limit is applied after the filters, like the entity read path does. A call
  // that results in a single object (a composite, an OUT/INOUT row) is read
  // the same way (`QueryBuilder.hs:240`).
  if (oneRow && options.limit === undefined) qb.limit(2);

  // Each computed embed is one lateral call over this row, read back as the
  // embed's own JSON under a private alias (`computedColumnAlias`).
  for (const join of computedJoins) {
    qb.select(knex.raw('??.?? AS ??', [joinJoinAlias(join), 'anygrest_value', computedColumnAlias(join)]));
    qb.joinRaw(`LEFT JOIN ${join.from(alias)} AS "${joinJoinAlias(join)}" ON TRUE`);
  }
  applyFilters(qb, options.filters, readOptions);
  applyOrders(qb, options.orders);
  if (options.limit !== undefined) qb.limit(options.limit);
  if (options.offset !== undefined) qb.offset(options.offset);

  const rows = ((await qb) as Record<string, unknown>[]).map(
    (row) => caseInsensitiveKeys(row) as Record<string, unknown>,
  );
  // The call reads its columns as text like an entity read does (`db/knex.ts`
  // keeps `int8` and friends as PostgreSQL's text), so its rows go through the
  // same serializer: `bigint` becomes a JSON number and a computed `always_true`
  // is the boolean its function returned, not `"1"` (`QuerySpec.hs:888-896`).
  const serialize = rowSerializer(database.dialect, table, rpcProjectedTypes(projection));
  for (const row of rows) serialize(row);
  // A computed embed renders its own key, which this level then shapes like any
  // other embed: one object for a to-one relationship, an array for a to-many
  // one (`QueryBuilder.hs:85-129`).
  for (const join of computedJoins) foldComputedJoin(join, rows);
  if (computedJoins.length > 0) {
    stripUnrequested(rows, options.select);
    stripComputedColumns(computedJoins, rows);
  }
  // A *scalar* call that returned SQL NULL is no row, not a row of nulls
  // (`RpcSpec.hs` "coerces a NULL composite to no row"). A `SETOF` result keeps
  // every row the function produced, even an all-NULL one — it is a real row of
  // the set (`reveal_big_jwt()` without claims is exactly that).
  const found = table?.setReturning ?? false
    ? rows
    : rows.filter((row) => Object.values(row).some((value) => value !== null && value !== undefined));
  // A body-sourced call is read as its own row (`pgrst_row`), which is the
  // object PostgREST's `pgrst_source` holds; a relation read answers its
  // columns as they were selected.
  const single = table?.singleObject === true;
  // The count column of the page is not a field of the call's row.
  const total = windowTotal && rows.length > 0 && TOTAL_COLUMN in rows[0]!
    ? Number(rows[0]![TOTAL_COLUMN])
    : found.length;
  for (const row of rows) delete row[TOTAL_COLUMN];
  if (options.single && total !== 1) {
    throw new AnygrestError(
      406,
      'PGRST116',
      'Cannot coerce the result to a single JSON object',
      `The result contains ${total} rows`,
    );
  }
  return { rows: oneRow ? found.slice(0, 1) : found, count, total };
}

/** How many rows the filters select over the call's result. */
async function countCallRows(
  database: DbHandle,
  source: import('knex').Knex.Raw,
  filters: FilterNode | null,
  readOptions: ApplyFiltersOptions,
): Promise<number> {
  const countQuery = database.knex.from(source).count<Array<Record<string, unknown>>>({ c: '*' });
  applyFilters(countQuery, filters, readOptions);
  const [raw] = await countQuery;
  const row = raw ? (caseInsensitiveKeys(raw) as { c?: number | string }) : undefined;
  return Number(row?.c ?? 0);
}
/**
 * One selected column of the result (`pgFmtAs`/`pgFmtSelectItem` in
 * `QueryBuilder.hs`): a plain column is a reference, a composite one is read
 * as an object and a `count()` as a number.
 */
function selectionOf(
  knex: import('knex').Knex,
  item: ProjectionItem,
  rowType: string,
  /** The declared type of the column, which a composite spells its own type. */
  dataType?: string,
): import('knex').Knex.Raw {
  if (item.computed) {
    // The function applied to the derived row (`QueryBuilder.hs:302-316`); it
    // is the column's value and has no stored counterpart.
    // `anygrest_rpc::items` names the row type an overloaded function needs.
    const row = item.computedRowType ?? RPC_TABLE;
    const expression = computedExpression(knex, undefined, { name: row }, item.computed);
    return knex.raw('?? as ??', [knex.raw(expression), item.as]);
  }
  const column = item.column;
  if (item.aggregate) return knex.raw(`??(??) as ??`, [knex.raw(item.aggregate), column, item.as]);
  if (item.jsonPath) {
    // A JSON path over a composite column: a composite has no arrow operator,
    // so it is wrapped in `to_jsonb` first (`Plan.hs:352-357`), exactly like a
    // stored composite column (`SqlFragment.hs` `pgFmtField`). The wrap spells
    // the type (`to_jsonb(val::complex)`), or a row whose value comes from a
    // row variable renders its fields numbered (`{"f1":…}`).
    // A composite's catalogue type is its own name (`test.complex`), which the
    // row type cannot stand in for; any other column is read as the row.
    const composite = dataType !== undefined && /^[^\s"()\[\]]+\.[^\s"()\[\]]+$/.test(dataType);
    const type = composite ? dataType : rowType;
    const source = `to_jsonb(CAST(${assertIdentifier(column)} AS ${assertIdentifier(type)}))`;
    return knex.raw('?? as ??', [knex.raw(jsonExpression(knex, source, item.jsonPath)), item.as]);
  }
  if (!item.single) return knex.raw('?? as ??', [column, item.as]);
  if (item.scalar) return knex.raw('?? as "t"', [column]);
  return knex.raw(`row_to_json(??)::${RPC_SHAPE} ->> ?? as ??`, [column, column, item.as]);
}

/**
 * The output name → type of the values the call's `select` renders: a computed
 * column is formatted by the function's return type, and an `as` alias renames
 * it (`serializerFor`'s `projected` map).
 */
export function rpcProjectedTypes(projection: ProjectionItem[]): Map<string, string> | null {
  const types = new Map<string, string>();
  for (const item of projection) {
    if (item.jsonPath) {
      // A path ending on `->>` reads the value's own text; `->` yields JSON.
      const last = item.jsonPath.operations[item.jsonPath.operations.length - 1];
      types.set(item.as.toLowerCase(), item.cast ?? (last?.kind === 'text' ? 'text' : 'json'));
      continue;
    }
    const type = item.computed?.returnType;
    if (type) types.set(item.as.toLowerCase(), type);
  }
  return types.size === 0 ? null : types;
}

/**
 * The column type a `row_to_json(…)::json ->> 'x'` object is read as. It is a
 * member of the `json` family, not a composite, because the driver would try
 * to decode a `record` into columns it does not know.
 */
export const RPC_SHAPE = 'json';

function applyOrders(
  qb: import('knex').Knex.QueryBuilder,
  orders: OrderNode[],
  /** The alias of the embed or the row type an order column is read through. */
  qualifier?: string,
): void {
  const seen = new Set<string>();
  for (const term of orders) {
    // A related term sorts the level by the embed's own column; there it is the
    // embed the RPC call renders, which this level cannot read from `order by`.
    if (term.foreignTable) continue;
    const key = `${term.column}:${term.ascending}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const column = assertIdentifier(term.column);
    applyOrderTerms(qb, [term], qualifier ? `${qualifier}.${column}` : column);
  }
}

