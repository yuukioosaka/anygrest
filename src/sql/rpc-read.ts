/**
 * The read side of `/rpc/:name`: query-string routing, overload resolution,
 * argument coercion and the projection of the function's rows.
 *
 * Kept apart from `rpc.ts` (which owns the database call) so the HTTP-shaped
 * decisions are unit-testable without a database. Everything here mirrors
 * PostgREST v12: the source references point at the Haskell modules.
 */
import type { ComputedColumnMeta, FunctionMeta, SchemaCache } from '../db/schema.js';
import type { TransactionMode } from '../db/session.js';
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

export type Media = 'json' | 'csv' | 'form' | 'text' | 'xml' | 'bytea' | 'other';

const JSON_TYPES = new Set(['application/json', 'application/vnd.pgrst.object+json']);

export function mediaOf(contentType: string | null | undefined): Media {
  const mime = (contentType ?? 'application/json').split(';')[0]!.trim().toLowerCase();
  if (mime === '' || JSON_TYPES.has(mime)) return 'json';
  if (mime === 'text/csv') return 'csv';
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
  /**
   * The `select` as the request wrote it.
   *
   * A call's select is parsed before the type of its result is known
   * (`parseRpcSelect` takes no schema), so a relation name in it is not
   * resolved there. The text is what lets the result read parse the select
   * against the relation the call is read as -- the relation whose keys the
   * embeds follow (`readCallEmbeds`).
   */
  selectText?: string;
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
export function rpcQueryParameters(
  search: URLSearchParams,
  isRpcRead: boolean,
  schema: SchemaCache,
  name: string,
  dbAggregates?: boolean,
): RpcQuery {
  const args = new Map<string, string>();
  const variadic = new Map<string, string[]>();
  const ftsArgs = new Set<string>();
  const filterParams = new URLSearchParams();

  // `arg::type=value` names both the argument and the type to cast it to
  // (`Plan.hs:217`, PostgREST's explicit-cast syntax).
  const suggested: Array<{ name: string; type: string }> = [];
  for (const [rawKey, value] of search.entries()) {
    // `and`/`or` are the logic-tree controls (`pLogicTree`), not arguments,
    // and a routine call resolves them like any read plan does.
    if (RESERVED.has(rawKey)) {
      if (rawKey === 'and' || rawKey === 'or') filterParams.append(rawKey, value);
      continue;
    }
    const key = rawKey.toLowerCase();
    // `pRequestFilter` (`QueryParams.hs:259-271`): a read tries the value as
    // an operator expression first and keeps it as an argument when it is not
    // one; an invoke always parses it as a filter, so `?n=gt.2` is a filter and
    // never an argument.
    if (isRpcRead ? FTS_VALUE.test(value) || FILTER_VALUE.test(value) : FILTER_VALUE.test(value)) {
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
    select: parseRpcSelect(selectParam, dbAggregates),
    ...(selectParam === null ? {} : { selectText: selectParam }),
    selectExplicit,
    filters: parseRpcFilters(filterParams),
    orders: parseRpcOrders(search.get('order')),
    ...(isRpcRead ? { readSearch: rpcReadSearch(search, filterParams, new Set(args.keys())) } : {}),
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
function rpcReadSearch(search: URLSearchParams, filterParams: URLSearchParams, argumentNames: Set<string>): URLSearchParams {
  const read = new URLSearchParams();
  const select = search.get('select');
  if (select !== null) read.set('select', select);
  const filters = new Set<string>();
  for (const [key, value] of filterParams.entries()) {
    read.append(key, value);
    filters.add(key);
  }
  for (const [key, value] of search.entries()) {
    // A key the request kept as an argument is not a column of the result and
    // is not a control either: `?id=2` for a routine taking `id` used to reach
    // the read as a filter of `id`, asking a routine that returns `articles`
    // for an `id` column (`42703`).
    if (argumentNames.has(key.toLowerCase())) continue;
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
  const parseError = error as { status?: number; code?: string; message?: string; details?: string | null };
  throw new AnygrestError(
    parseError.status ?? 400,
    parseError.code ?? 'PGRST100',
    parseError.message ?? String(error),
    parseError.details ?? null,
  );
}

/**
 * Parses an RPC `select`. `dbAggregates` false refuses aggregate items here, so a
 * routine's result cannot aggregate unless the server enables it.
 */
export function parseRpcSelect(selectParam: string | null, dbAggregates?: boolean): SelectNode[] {
  if (selectParam === null || selectParam.trim() === '' || selectParam.trim() === '*') {
    return [{ kind: 'column', column: '*', alias: '*' }];
  }
  try {
    return parseSelect(selectParam, dbAggregates === undefined ? {} : { dbAggregates });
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
  raw: string | Uint8Array | null;
  /** `true` when the body is a JSON object (or empty, which means `{}`). */
  isJsonObject: boolean;
  /** The client's own spelling of each key of a JSON body, keyed lower-case. */
  written?: Map<string, string>;
  /** The parsed body, as its document will be re-encoded for an unnamed parameter. */
  value?: unknown;
  /**
   * The JSON object the body carries. A routine that returns `json` answers
   * the document it was given, and the driver folds `json` keys to lower case
   * when it decodes them, so the value read back cannot stand in for it.
   */
  document?: Record<string, unknown>;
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
export function bodyArguments(body: string | Uint8Array | null, media: Media): BodyArguments {
  const empty: BodyArguments = { named: new Map(), raw: null, isJsonObject: false };
  if (body === null) return empty;
  if (typeof body !== 'string') return { named: new Map(), raw: body, isJsonObject: false };
  // `(MTTextCSV, _) -> csvToJson <$> CSV.decodeByName` (`Payload.hs:65-67`): the
  // header line names the keys, and a `NULL` cell is a JSON null. The call's
  // arguments are those keys.
  if (media === 'csv') {
    const rows = csvObjects(body);
    const first = rows[0];
    return first === undefined
      ? { named: new Map(), raw: body, isJsonObject: false }
      : jsonObject(first, JSON.stringify(first));
  }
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
      // Only the first object of an array payload is used (`RpcSpec.hs:966`),
      // and the document handed to `json_to_record` is that object, not the
      // array around it.
      const first = value[0];
      if (isPlainObject(first)) return { ...jsonObject(first, JSON.stringify(first)), document: first };
      return { named: new Map(), raw: body, isJsonObject: false };
    }
    if (isPlainObject(value)) return { ...jsonObject(value, body), document: value };
    return { named: new Map(), raw: body, isJsonObject: false };
  }
  return { named: new Map(), raw: body, isJsonObject: false };
}

function lastWins(search: URLSearchParams): Map<string, unknown> {
  const map = new Map<string, unknown>();
  for (const [key, value] of search.entries()) map.set(key, value);
  return map;
}

/**
 * A JSON object body, keyed by the lower-case parameter name it matches. The
 * spelling the client wrote is kept alongside, because the document a call
 * hands `json_to_record` is the client's own: a case-sensitive JSON key ("A",
 * not "a") must reach the routine as written.
 */
/**
 * `csvToJson` (`Payload.hs:130-146`): the header line names the keys, and a
 * `NULL` cell is a JSON null. Quoted cells may hold commas and doubled quotes;
 * a quoted cell's literal `NULL` stays a string.
 */
function csvObjects(body: string): Array<Record<string, unknown>> {
  const rows: Array<Array<string | null>> = [];
  for (const line of body.split(/\r?\n/)) {
    if (line === '') continue;
    const cells: string[] = [];
    let cell = '';
    let quoted = false;
    for (let index = 0; index < line.length; index++) {
      const char = line[index]!;
      if (quoted) {
        if (char !== '"') cell += char;
        else if (line[index + 1] === '"') {
          cell += '"';
          index++;
        } else quoted = false;
      } else if (char === '"' && cell === '') quoted = true;
      else if (char === ',') {
        cells.push(cell);
        cell = '';
      } else cell += char;
    }
    cells.push(cell);
    rows.push(cells.map((value, index) => (value === 'NULL' && !line.startsWith('"', line.indexOf(value) ) ? null : value)));
  }
  const header = rows.shift();
  if (header === undefined) return [];
  return rows.map((cells) => {
    const row: Record<string, unknown> = {};
    header.forEach((name, index) => {
      if (name !== null) row[name] = cells[index] ?? null;
    });
    return row;
  });
}

function jsonObject(value: Record<string, unknown>, raw: string): BodyArguments {
  const named = new Map<string, unknown>();
  const written = new Map<string, string>();
  for (const [key, entry] of Object.entries(value)) {
    named.set(key.toLowerCase(), entry);
    written.set(key.toLowerCase(), key);
  }
  return { named, raw, isJsonObject: true, written, value };
}

/**
 * The document a single unnamed `json`/`jsonb` parameter receives: the body
 * exactly as written, with the client's key spellings restored (`jsonObject`
 * keys by the lower-case name the routine is matched on). Numbers and nesting
 * are the parser's, because the object itself is re-encoded here -- only the
 * unnamed parameter needs a document, and its own bytes are those of an object
 * whose keys may have been case-folded.
 */
function jsonDocument(body: BodyArguments): string {
  return body.value === undefined ? (body.raw as string) : JSON.stringify(body.value);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** What the query string and body of one request contribute. */
export interface RpcArguments {
  /** The exposed schema the routine is resolved in. */
  schema: SchemaCache;
  name: string;
  query: RpcQuery;
  body: BodyArguments;
  media: Media;
  method: string;
  /** `Prefer: params=single-object`, read from the request's preferences. */
  singleObject?: boolean;
  /**
   * The body exactly as the client sent it. A JSON body is handed to
   * `json_to_record` verbatim (`Payload.hs:51-58`: `JSON.decode` is for the
   * *keys*, the document the function receives is `reqBody`), so a key's
   * spelling and a number's literal form reach the routine unchanged.
   */
  text?: string | Uint8Array;
  /**
   * The keys `findProc` matches on, when the caller knows them: the `?columns=`
   * list of an invoke and the query-string keys of a read (`Plan.hs:217-241`).
   */
  argumentKeys?: string[];
  /** The `?columns=` list (`iColumns`), which restricts a JSON body's keys. */
  columnKeys?: string[];
}

/** The argument set of a plain `GET` (no body). */
export function matchQueryString(search: URLSearchParams, schema: SchemaCache, name: string): RpcArguments {
  return {
    schema,
    name,
    query: rpcQueryParameters(search, true, schema, name),
    body: { named: new Map(), raw: null, isJsonObject: false },
    media: 'json',
    method: 'GET',
  };
}

// ---------------------------------------------------------------------------
// overload resolution (`Plan.hs:276-327`)
// ---------------------------------------------------------------------------

/**
 * `planTxMode` (`MainTx.hs:209-211`, `Plan.hs:241-245`): a read of a routine
 * (`InvRead`) runs `READ ONLY` whatever its volatility; an invoke does only
 * when the routine is `stable` or `immutable`. So a `GET` of a `volatile`
 * routine is refused by PostgreSQL (`25006`) instead of taking effect, which
 * is the 405 the spec expects of `GET /rpc/callcounter`.
 *
 * An overloaded name has no single volatility, and the request fails when the
 * plan is made anyway, so such a request keeps the default write mode.
 */
export function routineTxMode(args: RpcArguments): TransactionMode {
  // `(InvRead _, _) -> SQL.Read` (`Plan.hs:242`), and `readPlan`'s own
  // `SQL.Read` (`Plan.hs:220`) for every read of a relation.
  if (args.method.toUpperCase() !== 'POST') return 'read';
  if (args.schema.functionCandidates(args.name).length !== 1) return 'write';
  return resolveFunction(args.schema, args.name, args, args.method).fn.volatile ? 'write' : 'read';
}

export interface ProcMatch {
  fn: FunctionMeta;
  /**
   * The row a value-shaped call produces, when PostgreSQL produces one: a
   * routine declared with `OUT`/`INOUT` parameters answers one `record` of
   * them (`funcReturnsSingleComposite`), so the call is read as `pgrst_call`
   * and its columns are those parameters.
   */
  row?: { name: string; columns: Array<{ name: string; type: string }> };
  /** The parameter the single unnamed-argument fallback supplies. */
  unnamed?: FunctionMeta['arguments'][number];
  /**
   * The document a body call hands over, when it has one. `Payload.hs:43-48`
   * keeps a JSON body as `RawJSON`, i.e. the request's own bytes; the parsed
   * object is only what `json_to_record` needs to name the arguments, so the
   * bytes are what the routine receives -- a key keeps the spelling and a
   * number the literal the client wrote.
   */
  document?: string;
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
  raw?: string | Uint8Array;
  /** Every value of the variadic argument, in order (`K2`). */
  variadicValues?: unknown[];
  /** The client's own spelling of each JSON body key, so the document keeps it. */
  written?: Map<string, string>;
  /** The body exactly as sent, which a JSON call hands to `json_to_record`. */
  text?: string | Uint8Array;
  /**
   * The JSON document the request carried. A routine given that body as its
   * one argument answers it, so its result is this document as written.
   */
  body?: Record<string, unknown>;
  /**
   * The keys `findProc` was given (`argumentsKeys`, `Plan.hs:274-283`): the
   * `?columns=` list of an invoke, the body's keys without one, the query
   * string's keys for a read. The error and hint messages name exactly these.
   */
  argumentKeys: string[];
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
  // `paramKeys` (`Plan.hs:217-241` `paramKeys`): `iColumns` for an invoke, the
  // query-string keys for a read. `iColumns` is the JSON body's keys when the
  // request has no `?columns=` (`Payload.hs:43-48`) and the `?columns=` list
  // when it has one; either way `argumentKeys` carries it. A body key is a
  // *body* key, so it is only added to the matching set for an invoke.
  const paramKeys = args.argumentKeys ?? (isInvokePost ? [] : query.keys);
  // `iColumns` itself: the `?columns=` list, which `argumentKeys` also holds
  // alongside a form body's keys. A JSON key outside it is not an argument
  // (`Payload.hs:43-48` makes such a body `RawJSON`, so only the listed
  // columns are parsed out of it).
  const columnKeys =
    args.columnKeys === undefined
      ? null
      : new Set(args.columnKeys.map((key) => key.trim().toLowerCase()).filter((key) => key !== ''));
  // A JSON body's keys *are* `paramKeys` when nothing else names them: without
  // `?columns=` the keys are the argument set (`Payload.hs:43-48`).
  // With `?columns=` the keys are exactly that list (`paramKeys = iColumns`,
  // `Plan.hs:234-238`), so a body key outside it is not an argument; without
  // it the body's keys are the argument set (`Payload.hs:43-48`).
  const keys = new Set<string>(paramKeys);
  if (isInvokePost && columnKeys === null) for (const key of body.named.keys()) keys.add(key);
  // `matchesParams` is handed `iColumns` (the `?columns=` list, or the body's
  // keys when the request has no `?columns=`, `Plan.hs:217-241`); the other
  // keys are only named in the error.
  const matchKeys = isInvokePost && columnKeys !== null ? columnKeys : keys;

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
    if (matchesParams(candidate, matchKeys, hasRawBody(media, isInvokePost))) matched.push(candidate);
    else if (hasSingleUnnamedParam(candidate, media, isInvokePost)) fallback.push(candidate);
  }

  // `findProc` (`Plan.hs:279-285`): any number of named matches other than one
  // is ambiguous, and only *no* named match falls back to the single unnamed
  // parameter routine (which is ambiguous in turn when several fit).
  if (matched.length > 1) throw ambiguous(schema.schema, name, matched, body.written);
  if (matched.length === 0 && fallback.length > 1) {
    throw ambiguous(schema.schema, name, fallback);
  }
  if (matched.length === 0 && fallback.length === 0) {
    // The keys are named as the client wrote them: a JSON body's `{"A":1}`
    // is reported as `A`, not as the lower-case name it matches.
    const reported = [...keys]
      .map((key) => body.written?.get(key) ?? key)
      .sort();
    // `matchesParams` (`Plan.hs:330-331`) is given the JSON body's keys even
    // when `?columns=` numbered the arguments, so the message names them too.
    if (body.written !== undefined) {
      for (const [key, written] of body.written) {
        if (!keys.has(key) && !reported.includes(written)) reported.push(written);
      }
      reported.sort();
    }
    // `NoRpc` names the `argumentsKeys` set `findProc` was given, which for a
    // JSON body without `?columns=` is its keys as the client spelled them
    // (`Payload.hs:39-51`: `ProcessedJSON raw keys`); the hint's parameter-list
    // search reads the lower-case names the routine is matched on.
    const searched = isInvokePost && body.written !== undefined ? reported : [...matchKeys].sort();
    // `NoRpc` carries `lookupProcName` (`Plan.hs:279`) -- *every* routine that
    // shares the name, not the partition `findProc` just took apart -- so the
    // hint can compare parameter lists even though none of them matched.
    throw noRpcError(schema, name, searched, { method, media }, candidates);
  }
  const fn = matched[0] ?? fallback[0]!;
  // The catalogue's own spelling of every parameter, which a quoted name
  // (`"fullName"`) keeps (`rawArgumentNames`).
  const rawDeclared = fn.rawArgumentNames;
  if (matched.length === 0) {
    // `OnePosParam` (`Query.hs:70`): the raw body is the value of the one
    // parameter, positional.
    // `OnePosParam` (`Query.hs:70`): the raw body is the value of the one
    // parameter, positional. It is the request's own bytes, so a JSON document
    // reaches a `json`/`jsonb` parameter as the client wrote it.
    return {
      fn,
      unnamed: fn.arguments[0],
      ...(body.document !== undefined ? { body: body.document } : {}),
      argumentKeys: [...matchKeys].sort(),
      // The fallback's routine takes one unnamed argument, so nothing of the
      // body names a parameter and there is nothing left to bind.
      named: new Map(),
      jsonBody: false,
      // `payloadAttributes` keeps the request's own bytes for a JSON body
      // (`Payload.hs:39-51`: `ProcessedJSON raw keys`), so an unnamed
      // `json`/`jsonb` parameter receives the document as the client wrote it:
      // `{"A":1}` stays `{"A":1}`, not the object re-encoded from its parsed
      // keys. A CSV body is the exception -- there the document *is* the JSON
      // `csvToJson` built from it.
      raw:
        media === 'csv'
          ? JSON.stringify(Object.fromEntries(body.named))
          : media === 'json' && body.written !== undefined
            ? (body.raw as string) ?? jsonDocument(body)
            : (body.raw ?? ''),
      ...(rawDeclared ? { rawDeclared } : {}),
    };
  }
  // `KeyParams (specifiedParams …)` (`Plan.hs:1168-1173`): only the parameters
  // the call names are bound, the others keep their defaults.
  const specified = fn.arguments.filter((argument) => argument.name !== null && keys.has(argument.name));
  // `specified` keeps the catalogue's own order and its name→type pairing,
  // which a named call needs: the position of a parameter is what pairs it with
  // its type, and reordering to the request's order would give `SSN` the type
  // of `user`.
  const match = assemble(fn, query, body);
  return {
    ...match,
    // A routine declared with `OUT`/`INOUT` parameters answers one `record` of
    // them; its columns are those parameters (`SchemaCache.hs:407-410`).
    ...(fn.outParam && (fn.tableColumns ?? []).length > 0
      ? {
          row: {
            name: fn.name,
            columns: (fn.tableColumns ?? []).map((column) => ({ name: column.name, type: column.type })),
          },
        }
      : {}),
    argumentKeys: [...matchKeys].sort(),
    // The document a JSON call hands to `json_to_record` (`Payload.hs:51-58`).
    ...(match.jsonBody && typeof body.raw === 'string' ? { text: body.raw } : {}),
    written: body.written ?? new Map(),
    named: new Map([...match.named].filter(([key]) => columnKeys === null || columnKeys.has(key))),
    declared: specified,
    ...(rawDeclared ? { rawDeclared } : {}),
  };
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
  // `matchesParams` counts only the parameters a request can supply: an
  // `OUT`/`INOUT` one is a column of the result, not an argument
  // (`SchemaCache.hs` `routineParams`).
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
/** `true` for a `json`/`jsonb` type, whose value is its own document. */
function isJsonType(type: string | undefined): boolean {
  return /^(?:pg_catalog\.)?jsonb?$/.test((type ?? '').trim().toLowerCase());
}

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
      named: new Map(
        only.name === null || body.raw === null || typeof body.raw !== 'string'
          ? []
          : [[only.name, JSON.parse(body.raw)]],
      ),
      jsonBody: true,
      argumentKeys: [],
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
  // `Payload.hs:51-58` hands the routine `reqBody`, the request's own bytes:
  // the parsed object names the arguments, but what the parameters are bound
  // to is the document as written, so a key keeps its spelling and a number
  // its literal.
  const document = body.document !== undefined && typeof body.raw === 'string' ? body.raw : undefined;
  return {
    fn,
    named,
    jsonBody: body.isJsonObject,
    argumentKeys: [],
    ...(document !== undefined ? { document } : {}),
    ...(variadicValues ? { variadicValues } : {}),
    ...(body.written ? { written: body.written } : {}),
    ...(body.isJsonObject && body.raw !== null ? { text: body.raw } : {}),
  };
}

export function ambiguous(
  schemaName: string,
  name: string,
  overloads: FunctionMeta[],
  written?: Map<string, string>,
): AnygrestError {
  // `Error.hs:256`: `pdSchema <> "." <> pdName <> "(" <> params <> ")"`.
  const signatures = overloads
    .map(
      (fn) =>
        `${schemaName}.${name}(${fn.arguments
          .map(
            (argument, index) =>
              `${written?.get(argument.name ?? '') ?? fn.rawArgumentNames?.[index] ?? argument.name ?? ''} => ${argument.type}`,
          )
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
  /** The keys as the client spelled them, for the hint's parameter-list search. */
  writtenKeys?: string[],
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
  // `NoRpc` carries the name's own overloads (`Plan.hs:279`), which is the set
  // `noRpcHint` searches by parameter list; a name the cache has never heard of
  // carries none, and the routine names of the schema become the fuzzy set.
  const hint = onlySingleParams ? null : rpcHint(schema, name, writtenKeys ?? argumentKeys, allCandidates);
  return new AnygrestError(404, 'PGRST202', message, details, hint);
}

/** `noRpcHint` (`Error.hs:375-388`) with a bigram similarity as the fuzzy set. */
export function rpcHint(
  schema: SchemaCache,
  name: string,
  argumentKeys: string[],
  allCandidates: FunctionMeta[],
): string | null {
  // `noRpcHint` (`Error.hs:379-388`): with no overload of the name to compare,
  // the routine *names* of the schema are the fuzzy set; otherwise it is the
  // parameter lists of the name's own overloads.  The set holds every routine
  // name of the exposed schema, the reported one included, but the closest
  // match skips it: a suggestion that repeats the name is no suggestion
  // (`NoRpc` is only raised when the name has no overload that matches).
  const allNames = [...schema.functions.keys()];
  const names = allNames.filter((candidate) => candidate !== name);
  if (allCandidates.length === 0) {
    const exact = allNames.includes(name) ? name : null;
    const suggestion = exact ?? closestName(name, names, 0.75);
    return suggestion ? `Perhaps you meant to call the function ${schema.schema}.${suggestion}` : null;
  }
  // `pdParams` holds every parameter the routine declares, and `ppName` is its
  // *type* name when the parameter is unnamed -- so a one-argument routine is
  // `(text)`, never `()`.
  const groups = allCandidates.map((fn) => `(${listToText(fn.arguments.map((argument) => argument.name ?? argument.type ?? ''))})`);
  const suggestion = closestName(`(${argumentKeys.join(', ')})`, groups, 0.33);
  return suggestion === null ? null : `Perhaps you meant to call the function ${schema.schema}.${name}${suggestion}`;
}

/** `listToText` (`Error.hs:381-383`): the routine's parameters, sorted and comma-joined. */
function listToText(names: string[]): string {
  return [...names].sort().join(', ');
}

/**
 * `Fuzzy.getOneWithMinScore` (`Data.FuzzySet` 0.2.4, which PostgREST imports as
 * `Fuzzy`, `Error.hs:35`): the closest candidate at or above `minScore`, or
 * `null`. `fromList` builds a `defaultSet` -- gram sizes 2 and 3, Levenshtein
 * scoring -- and `getOne` asks for 0.33, so the scores here are Levenshtein
 * similarities of the case-folded strings, not a longest-common-substring
 * ratio: `(a, b)` scores 0.375 against `(a, b, smthelse)` and 0.333 against
 * `(a, b, zzzzzzzzzz)`, and both clear the threshold.
 */
function closestName(needle: string, candidates: string[], minScore: number): string | null {
  const key = needle.toLowerCase();
  // `getWithMinScore` answers an exact (case-folded) entry with 1 before it
  // looks at any gram.
  if (candidates.some((candidate) => candidate.toLowerCase() === key)) return needle;
  // `sizes = reverse (enumFromTo lower upper)`: the trigrams are tried first,
  // and the bigrams only when the larger size produced no match at all.
  for (const size of [3, 2]) {
    const found = matchesAt(candidates, key, size, minScore);
    if (found !== null) return found;
  }
  return null;
}

/**
 * `getMatches` for one gram size: the cosine similarity of each candidate's
 * gram vector against the query's, keeping the top 50 by cosine. With
 * `useLevenshtein` on (the `defaultSet`) those are re-scored by
 * `levenshteinNorm`, and that is the score `getWithMinScore` filters on.
 */
function matchesAt(candidates: string[], query: string, size: number, minScore: number): string | null {
  const queryVector = gramVector(query, size);
  const queryMagnitude = norm([...queryVector.values()]);
  const scored: Array<{ score: number; candidate: string }> = [];
  for (const candidate of candidates) {
    const vector = gramVector(candidate, size);
    let dot = 0;
    for (const [gram, count] of queryVector) dot += count * (vector.get(gram) ?? 0);
    if (dot === 0) continue;
    const magnitude = norm([...vector.values()]);
    const denominator = queryMagnitude * magnitude;
    scored.push({ score: denominator === 0 ? 0 : dot / denominator, candidate });
  }
  if (scored.length === 0) return null;
  scored.sort((a, b) => b.score - a.score);
  const rescored = scored
    .slice(0, 50)
    // `distance query entry`: both sides are the case-folded strings, since
    // `getWithMinScore` hands `getMatches` its `key` and an entry stores its own
    // lower-cased spelling. The score is what `getWithMinScore` filters on --
    // the cosine only decides which 50 survive to be re-scored.
    .map((entry) => ({ score: levenshteinNorm(query, entry.candidate.toLowerCase()), candidate: entry.candidate }));
  rescored.sort((a, b) => b.score - a.score);
  const best = rescored.find((entry) => entry.score >= minScore);
  // `getMatches` maps the entry back through `exactSet`, so the suggestion is
  // spelled the way the set was given it, not as it was case-folded.
  return best === undefined ? null : best.candidate;
}

/**
 * `normalized` (`Data.FuzzySet.Util`): lower-case, keeping only alphanumerics,
 * spaces and commas -- so the parentheses and underscores of a parameter list
 * are dropped before the grams are taken.
 */
function normalizedFuzzy(value: string): string {
  return [...value.toLowerCase()].filter((char) => /[\p{L}\p{N} ]/u.test(char) || char === ',').join('');
}

/** `gramVector` (`Data.FuzzySet.Internal`): the n-grams of the hyphen-wrapped value, counted. */
function gramVector(value: string, size: number): Map<string, number> {
  const wrapped = `-${normalizedFuzzy(value)}-`;
  const counts = new Map<string, number>();
  for (let offset = 0; offset + size <= wrapped.length; offset += 1) {
    const gram = wrapped.slice(offset, offset + size);
    counts.set(gram, (counts.get(gram) ?? 0) + 1);
  }
  return counts;
}

/** `Util.norm`: the euclidean norm of the gram counts. */
function norm(counts: number[]): number {
  return Math.sqrt(counts.reduce((sum, count) => sum + count * count, 0));
}

/**
 * `levenshteinNorm` (`Data.Text.Metrics`): `1 - distance / max length`, the
 * edit distance measured over the two strings' code points.
 */
function levenshteinNorm(a: string, b: string): number {
  const left = [...a];
  const right = [...b];
  if (left.length === 0 && right.length === 0) return 1;
  let previous = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let i = 1; i <= left.length; i += 1) {
    const current = [i];
    for (let j = 1; j <= right.length; j += 1) {
      const substitution = previous[j - 1]! + (left[i - 1] === right[j - 1] ? 0 : 1);
      current[j] = Math.min(previous[j]! + 1, current[j - 1]! + 1, substitution);
    }
    previous = current;
  }
  const distance = previous[right.length]!;
  return 1 - distance / Math.max(left.length, right.length);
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
  /** The catalogue type of the column, so a JSON value is not re-wrapped. */
  dataType?: string;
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
      // `funcReturnsScalar`: the call's value is one column of the derived row,
      // so it is projected as the value itself (`CallPlan.hs:184-190`).
      scalar: table.columns.length === 1 && table.columns[0]!.name === stored,
      dataType: table.columns.find((column) => column.name === stored)?.dataType,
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

/**
 * `true` for a routine whose one value is a row rather than a scalar: a
 * composite type, the unnamed `record`, or a `RETURNS TABLE`.
 */
function rowValued(fn: FunctionMeta): boolean {
  return fn.composite || fn.returnsRecord === true || (fn.tableColumns?.length ?? 0) > 0;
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
  /**
   * `true` when the result is the call's bare value rather than its row: a
   * scalar as itself (`SELECT (f(…)) AS t`) and an `OUT`/`INOUT` row as the
   * record PostgreSQL returns it as (`SELECT (f(…)) AS pgrst_call`).
   */
  value = false,
  /**
   * The SQL that evaluates to one value (`(f(…))`, `(f(…))::text`), when a
   * JSON body needs it as a `FROM` item instead of the routine being named
   * here.
   */
  invokedExpression?: string,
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
  // The routine's name as `pg_proc` spells it, not the lower-case key the cache
  // matches on: `test."quotedFunction"` is a different routine from
  // `test.quotedfunction`, and the folded key would call the latter.
  const declared = fn.declaredName ?? fn.name;
  const name = owner === undefined ? quoteName(declared) : `${quoteName(owner)}.${quoteName(declared)}`;
  /** The routine as the request would spell it, for error messages. */
  const routine = owner === undefined ? declared : `${owner}.${declared}`;
  // PostgreSQL has named arguments (`a := 1`). CockroachDB,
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
    // A `RETURNS TABLE(a text)` with one column is a row whose single value the
    // driver alone would hand back as a bare scalar, so it needs `to_jsonb`
    // too; `multi_column_table_return` is already a composite.
    // A composite is asked for through its text form (`row_to_json`) so the
    // driver reads it with its own keys; `to_jsonb` re-encodes the object and
    // folds every quoted key to lower case. A `json`/`jsonb` result is handed
    // on unchanged, which is the document the routine produced.
    if (family !== 'postgres') return call;
    // An `OUT`/`INOUT` record is a row of its parameters whatever type the
    // routine declares (`funcReturnsSingleComposite`, `QueryBuilder.hs:240`),
    // so it always takes the JSON form; a bare value keeps its own.
    // A row of `OUT`/`INOUT` parameters can only be read from a `FROM` item,
    // where PostgreSQL names the columns; `result` supplies it.
    // The row has to come from a sub-select: PostgreSQL drops the column name
    // of a function's single `OUT` column when the call itself is the `FROM`
    // item (`to_jsonb(p)` is `6`), but a derived table keeps it
    // (`to_jsonb(p.*)` is `{"num_plus_one":6}`).
    if (fn.outParam === true) return `to_jsonb("_pgrst_call".*)`;
    // A `RETURNS TABLE(...)` / `RETURNS SETOF record` row is named only by a
    // derived table: `to_jsonb(f())` collapses a one-column row to a bare
    // scalar (`single_column_table_return` answered `[null]`).
    if (fn.setReturning && rowValued(fn) && fn.returnsRecord !== true && family === 'postgres')
      return `to_jsonb("_pgrst_call")`;
    if (match.row !== undefined) return `to_jsonb(${call})`;
    if (!rowValued(fn)) return call;
    return /^(?:pg_catalog\.)?jsonb?$/.test((fn.returnType ?? '').trim().toLowerCase()) ? call : `to_jsonb(${call})`;
  };

  // Oracle's `SELECT` requires a `FROM`; `dual` is its one-row table.
  const fromClause = family === 'oracle' ? ' from dual' : '';
  const result = (props: string): string => {
    // A `json`/`jsonb` value is its own document, so it is read as the text
    // PostgreSQL printed: the driver parses a `jsonb` column into a JS object
    // and folds every key to lower case on the way (`RowDescription` has no
    // JSON type of its own).
    if (value) {
      // `invoked` may already answer a `jsonb` expression (`to_jsonb(…)` for
      // a row-valued call). Wrapping that in parentheses would make it a
      // composite again, and PostgreSQL would print it as its text form
      // `(6)` instead of the object.
      const expression = invoked(props);
      const composite = expression === `${name}(${props})`;
      // An `OUT`/`INOUT` row is named by the `FROM` item, which is the call:
      // `to_jsonb(f(5))` is the bare value `6`, `to_jsonb(p)` over the row is
      // `{"num_plus_one":6}`.
      // The `FROM` item needs its own alias: naming it `${from}` would shadow
      // the column alias, and `to_jsonb("pgrst_call")` would read the
      // routine value (`6`) instead of the row.
      const rowSource =
        (fn.outParam === true || (fn.setReturning && rowValued(fn) && fn.returnsRecord !== true)) && family === 'postgres'
          ? ` from (select * from ${name}(${props})) as "_pgrst_call"`
          : '';
      return `select ${composite ? `(${expression})` : expression}${rowSource === '' && isJsonType(fn.returnType) ? '::text' : ''} as ${from}${fromClause}${rowSource}`;
    }
    // A set-returning routine is read with `SELECT * FROM`; Oracle spells a
    // table function `TABLE(...)` and takes no `AS` before the alias.
    if (family === 'oracle') return `select * from table(${name}(${props})) ${from}`;
    // `funcReturnsSingleComposite` (`QueryBuilder.hs:240`) reads the call's one
    // value, so the row of a `Single (Composite …)` is that value spelled out
    // as its JSON text: the driver would fold the keys of a `jsonb` column.
    // A routine with `OUT`/`INOUT` parameters answers one `record`, not a set
    // of rows (`funcReturnsSingleComposite`, `QueryBuilder.hs:240`): it is
    // read as `pgrst_call`, one row whose columns are those parameters.
    // `funcReturnsSingleComposite` (`QueryBuilder.hs:240`): an `OUT`/`INOUT`
    // routine answers one `record` of its parameters, never a set, so the call
    // The record is read through `to_jsonb`, so the columns it holds survive
    // as JSON; a one-column record prints as that column's value alone.
    // A row is always read through `to_jsonb`. An `OUT`/`INOUT` routine is a
    // row of its parameters however it declares its type -- `single_out_param`
    // declares `integer` yet answers `{"num_plus_one":6}` -- and `::text`
    // would print the composite form `(6)` instead of an object.
    // An `OUT`/`INOUT` routine is a row of its parameters, so the call has to
    // be a `FROM` item for PostgreSQL to name the columns:
    // `to_jsonb(f(5))` is the value `6` (`single_out_param` declares
    // `integer`), while `to_jsonb(p)` over the row is
    // `{"num_plus_one":6}` -- which is the `_postgrest_t` upstream
    // aggregates (`asJsonSingleF`, `Query/SqlFragment.hs:228-234`).
    if (fn.outParam === true && family === 'postgres')
      return `select to_jsonb(${from}) as ${from} from ${name}(${props}) as ${from}`;
    // A genuine scalar (`Single (Scalar …)`) is its own value; only a `json`
    // one needs no cast, the driver reading its text form.
    //
    // A `Single (Composite …)` is NOT spelled out here: `funcTableName`
    // (`Catalog/Routine.hs:135-139`) answers the table name for
    // `Single (Composite qi _)` exactly as for `SetOf`, so the call is read as
    // that table's rows and falls through to the derived table below. Casting
    // it to `::text` made one `t` column out of the composite, so a read of the
    // relation's own columns failed (`42703`) and the object only survived as
    // its text form `{"t":"(2,\"…\",postgres)"}`.
    if (!fn.setReturning && !isJsonType(fn.returnType) && !rowValued(fn) && family === 'postgres')
      return `select (${name}(${props}))::text as ${from}`;
    // A `RETURNS TABLE(...)` routine declares its columns as parameters in
    // `t` mode, and a derived table keeps those names: `select * from f()`
    // hands back `a | b`, so the read can project, filter and order by them
    // (`Plan.hs:594-608` swaps only the read `from`). The names are
    // `tableColumns`, which `tableColumnsOf` fills from `proallargtypes`.
    //
    // A one-column `RETURNS TABLE(a text)` is the exception, and only because
    // it carries no `tableColumns`: it reports `prorettype = text`, so
    // PostgreSQL names its column `f1` rather than after the OUT parameter,
    // and `to_jsonb(p)` over the sub-select recovers `{"a":"A"}`
    // (`single_column_table_return`). `to_jsonb(p.*)` would keep `f1`.
    //
    // A `RETURNS SETOF <table>` names a real relation and is read as its own
    // columns, so it is left out here.
    if (fn.setReturning && (fn.tableColumns ?? []).length === 0 && fn.returnsRecord === true && fn.composite !== true && family === 'postgres')
      return `select to_jsonb(${from}) as ${from} from (select * from ${name}(${props})) as ${from}`;
    return `select * from ${name}(${props}) as ${from}`;
  };

  const call = result;
  // A single unnamed argument (`QueryBuilder.hs:159-166`, `:202-204`). Its
  // value is the request's own bytes, so a JSON body reaches a `json`/`jsonb`
  // parameter as the document the client wrote — keys and numbers unchanged.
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
    fn.rawArgumentNames?.[fn.arguments.indexOf(param)] ?? param.name!;

  /**
   * The name a body key is read under, and the name the `json_to_record` row is
   * relabelled to (`cfName`, `Plan.hs:219-224`): the routine's own parameter
   * name, always lower case. The client may spell a body key like a quoted
   * parameter (`{"fullName": "x"}`, `{"SSN": "y"}`) and `planToCall` folds it
   * onto the parameter, but the *call* still names the parameter as PostgreSQL
   * spells it (`pgFmtIdent (ppName a)`, `QueryBuilder.hs:229`), so the value
   * reaches a case-sensitive (`"fullName"`) parameter.
   */
  const readName = (param: FunctionMeta['arguments'][number]): string => param.name!;
  /**
   * The name PostgreSQL is given: the declared spelling of a quoted parameter
   * (`"fullName"`, `"SSN"`), and the lower-case name for every other. The name
   * is always quoted (`QueryBuilder.hs:229`, `pgFmtIdent (ppName a)`), because
   * a parameter may be spelled like a reserved word — `varchar`, `enum`,
   * `integer` — and an unquoted one is a syntax error in a named call
   * (`varchar := 'x'` is `syntax error at or near ":="`).
   */
  // `KeyParams (specifiedParams …)` (`Plan.hs:1168-1173`): only the parameters
  // the call names are bound, the rest keep their defaults. A call that names
  // none — `POST /rpc/f` with `{}` on a routine whose parameters all have
  // defaults — is the `NoParams` call (`QueryBuilder.hs:157-158`).
  if (params.every((param) => param.name === null || !match.named.has(param.name))) {
    return { sql: call(''), bindings: [] };
  }

  // A JSON body is the document the client sent, projected onto the parameters
  // the call binds: a key outside that set is not an argument (`Payload.hs:43-56`),
  // and the values reach the routine as they were written -- a key keeps its
  // spelling and a number keeps its literal form (`Payload.hs:51-58` hands over
  // `reqBody`). The other engines take the values positionally below.
  if (family === 'postgres' && match.jsonBody) {
    // `fromJsonBodyF` (`SqlFragment.hs:342-370`): the document goes into a
    // payload row, one lateral item turns it into a record typed by the
    // catalogue (a column per parameter), and the call is invoked against
    // that record. A parameter the call does not name keeps its default.
    const all = params.filter((param) => param.name !== null && validatedType(param.type) !== null);
    const bound = new Set(params.filter((param) => param.name === null || match.named.has(param.name)));
    const supplied = all.filter((param) => bound.has(param));
    // `typedCols` names each `json_to_record` column as PostgreSQL spelled the
    // parameter (`pgFmtIdent . cfName`, `SqlFragment.hs:356`), and `proargnames`
    // reaches `cfName` unfolded (`SchemaCache.hs:394`), so a quoted parameter
    // keeps its case: `{"fullName": "x"}` needs the column `"fullName"`, and a
    // lower-cased `fullname` would leave the value empty.
    const columns = all
      .map((param) => `${quote(written(param))} ${validatedType(param.type)!}`)
      .join(', ');
    const args = supplied
      .map((param) =>
        positional
          ? quote(param.name!)
          : `${param === variadic ? 'variadic ' : ''}${quote(written(param))} := ${quote(written(param))}`,
      )
      .join(', ');
    const bind = supplied.length === 0 ? [] : [match.document ?? match.text];
    const source =
      `(select ?::json as json_data) pgrst_payload, ` +
      `lateral (select * from json_to_record(pgrst_payload.json_data) as pgrst_body(${columns})) pgrst_body`;
    if (value) {
      // The call is a row value here too, so it takes the same JSON form as
      // a call without a body: `(f(…))` alone is the composite's text
      // `(1,"Windows 7",1)` (`returns_record_params`).
      const call = `${name}(${args})`;
      const expression = rowValued(fn) ? `to_jsonb(${call})` : `(${call})`;
      return { sql: `select ${expression} as ${from} from ${source}`, bindings: bind };
    }
    return { sql: `select ${from}.* from ${source}, lateral ${name}(${args}) ${from}`, bindings: bind };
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
      // A positional call binds `unknown` literals, like every other argument
      // PostgREST writes (`QueryBuilder.hs:231-237`): the routine's own
      // signature is what gives them a type. An array literal needs none —
      // PostgreSQL reads its `{...}` text against the declared parameter, and
      // a cast only restates a type `format_type()` cannot spell safely.
      args.push('?');
      bindings.push(argumentBinding(match.named.get(param.name!)));
    }
    return { sql: call(args.join(', ')), bindings };
  }
  for (const param of params.filter((param) => param.name !== null && match.named.has(param.name))) {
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
    default:
      return 'PostgreSQL';
  }
}

/** The JSON text of the arguments (the body itself, when it is one). */
/**
 * The JSON document the call hands `json_to_record`. Each key keeps the
 * spelling the client wrote (`written`), because the document is the client's
 * own: `{"A":1}` must not become `{"a":1}` on its way into the routine.
 */
export function jsonBodyText(values: Map<string, unknown>, written?: Map<string, string>): string {
  const object: Record<string, unknown> = {};
  for (const [key, value] of values) object[written?.get(key) ?? key] = value;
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
  /** Hard cap applied on top of `limit` (PostgREST `db-max-rows`). */
  maxRows?: number;
  count?: 'exact' | 'planned' | 'estimated';
  /** `true` when the function returns at most one row. */
  single: boolean;
  /** The plan media type: explain the call's statement instead of executing it. */
  explain?: (statement: { sql: string; bindings: readonly unknown[] }) => Promise<unknown>;
  /** The explained plan when `explain` was passed. */
  plan?: unknown;
}

export interface RpcReadResult {
  rows: Record<string, unknown>[];
  count: number | null;
  /** The explained plan when `explain` was passed. */
  plan?: unknown;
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
  // `db-max-rows` caps the page like a table read does: a set-returning
  // routine called without `limit` answers at most `maxRows` rows, and an
  // explicit `limit` is clamped to it. A singular read's `limit(2)` above is
  // the bound it needs to detect more than one row, so it is left alone.
  const limit = options.maxRows === undefined
    ? options.limit
    : options.limit === undefined
      ? options.maxRows
      : Math.min(options.limit, options.maxRows);
  if (limit !== undefined) qb.limit(limit);
  if (options.offset !== undefined) qb.offset(options.offset);

  if (options.explain !== undefined) {
    const compiled = qb.toSQL();
    const plan = await options.explain({ sql: compiled.sql, bindings: compiled.bindings as readonly unknown[] });
    if (options.count) {
      const countQuery = database.knex.from(source).select(database.knex.raw('1 as ??', ['pgrst_count']));
      applyFilters(countQuery, options.filters, readOptions);
      const countCompiled = countQuery.toSQL();
      await options.explain({ sql: countCompiled.sql, bindings: countCompiled.bindings as readonly unknown[] });
    }
    return { rows: [], count: null, total: 0, plan };
  }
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
  // `pgFmtSelectItem` (`SqlFragment.hs:383-400`) hands the value through as it
  // is; a composite is only turned into an object so the driver can read it,
  // and that wrap would rewrite a `json`/`jsonb` column's key order
  // (`to_jsonb('{"A":1}'::json)` is `{"a":1}`). A composite column keeps
  // `row_to_json`, which answers an object.
  if (item.scalar) {
    const json = item.dataType !== undefined && /^(?:pg_catalog\.)?jsonb?$/.test(item.dataType);
    return json ? jsonValue(knex, column, item.as) : knex.raw('?? as "t"', [column]);
  }
  return knex.raw(`row_to_json(??)::${RPC_SHAPE} ->> ?? as ??`, [column, column, item.as]);
}

/**
 * A `json`/`jsonb` value as the driver hands it on: the text form, which is the
 * document PostgreSQL printed, so a key keeps the spelling and the order it was
 * written with (`to_jsonb` would fold every key to lower case). The headless
 * reader leaves the text the driver delivers as it is.
 */
function jsonValue(
  knex: import('knex').Knex,
  column: string,
  as: string,
): import('knex').Knex.Raw {
  return knex.raw('??::text as ??', [column, as]);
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

























