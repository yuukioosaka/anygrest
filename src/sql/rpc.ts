import type { DbHandle } from '../db/knex.js';
import { caseInsensitiveKeys } from '../db/knex.js';
import type { ComputedColumnMeta, FunctionMeta, SchemaCache } from '../db/schema.js';
import { AnygrestError, translateDbError } from '../errors.js';
import type { FilterNode, OrderNode, SelectNode } from '../query/ast.js';
import { filterForEntity } from './filters.js';
import { computedEmbed, executeRead } from './read.js';
import { serializeValue } from './serialize.js';
import { filterParseError, splitOperator } from '../query/parser.js';
import { parseReadQuery } from '../query/request.js';
import {
  bodyArguments,
  jsonBodyText,
  buildCall,
  mediaOf,
  readCall,
  resolveFunction,
  rpcQueryParameters,
  typeOf,
  type Media,
  type ProcMatch,
  type RpcArguments,
} from './rpc-read.js';

/**
 * Query parameters that `pRequestFilter` never parses as filters
 * (`QueryParams.hs:194-196`): `reserved`, and the embeddable `order`, `limit`,
 * `offset`, `and`, `or` (matched on the last dot-separated word).
 */
const RPC_RESERVED = new Set(['select', 'columns', 'on_conflict']);
const RPC_CONTROL_WORDS = new Set(['order', 'limit', 'offset', 'and', 'or']);

/** Whether `pRequestFilter` skips the pair, i.e. `isFilter` is false. */
function isRpcControlKey(key: string): boolean {
  if (RPC_RESERVED.has(key)) return true;
  const dot = key.lastIndexOf('.');
  return RPC_CONTROL_WORDS.has(dot === -1 ? key : key.slice(dot + 1));
}

export interface RpcResult {
  /** The rows to render; a scalar call yields a single anonymous value. */
  rows: Record<string, unknown>[];
  /** `true` when the function returns a single value instead of rows. */
  scalar: boolean;
  /** `true` for a `SETOF <scalar>`: every row is one unnamed value. */
  setScalar?: boolean;
  /** `true` for a `void` function (204, no body). */
  void: boolean;
  /**
   * `funcReturnsSingle` (`Catalog/Routine.hs:109-112`): the result is one row,
   * so `pageCountSelectF` (`Query/SqlFragment.hs:534-538`) reports it as the
   * total and the page is never `206`.
   */
  single: boolean;
  /**
   * The media type of the value when the routine answers it as itself: the
   * `text`, `xml` or `bytea` of its return type (`SchemaCache.hs:996-1002`).
   */
  media?: string;
  /**
   * How `Plan/Negotiate.hs` sees the call's result: the relation its rows are
   * read from (`relIdentifier`), the scalar type it returns (a handler over
   * that type renders `f(sum(...))`), and whether the select is the default
   * one — a custom aggregate needs it to cover the whole result set.
   */
  negotiation?: { relation?: string; returnType?: string; defaultSelect: boolean };
  /** How many rows the call produced (the total for `Prefer: count=`). */
  total: number | null;
  /** The explained plan when `explain` was passed. */
  plan?: unknown;
}

/** What a `POST /rpc/:name` body contributes beyond the query string. */
export interface RpcBody {
  /** `Content-Type` header value (defaults to `application/json`). */
  contentType?: string | null;
  /** Parsed JSON value for `application/json` bodies (from `readJsonBody`). */
  json?: unknown;
  /** Raw body for every other media type; `octet-stream` arrives as bytes. */
  text?: string | Uint8Array | null;
}

/** Call options; the body is passed separately for backwards compatibility. */
export interface RpcOptions extends RpcBody {
  count?: 'exact' | 'planned' | 'estimated' | null;
  /** `Accept: application/vnd.pgrst.object+json` — one object, not an array. */
  object?: boolean;
  /** `Prefer: params=single-object` — the JSON body is the routine's one argument. */
  singleObject?: boolean;
  /**
   * The keys `findProc` matches on (`Plan.hs:217-241`): the `?columns=` list of
   * an invoke, and the query-string keys of a `GET`/`HEAD`. Omitted, the query
   * string stands in for both.
   */
  argumentKeys?: string[];
  /** The `?columns=` list (`iColumns`), which restricts a JSON body's keys. */
  columnKeys?: string[];
  /**
   * The `Range` header's page (`vTopLevelRange`), which replaces any
   * `limit`/`offset` of the query (`Plan.hs:1044-1052` `addRanges` replaces the
   * root `range_`), as `RangeSpec.hs:70-130` asserts of a routine.
   */
  limit?: number;
  offset?: number;
  /** Hard cap on the page (PostgREST `db-max-rows`), applied to the result rows. */
  maxRows?: number;
  /** The plan media type: explain the call's statement instead of executing it. */
  explain?: (statement: { sql: string; bindings: readonly unknown[] }) => Promise<unknown>;
  /** Whether the call's `select` may use aggregates (`db-aggregates-enabled`, off by default). */
  dbAggregates?: boolean;
}

/**
 * Calls a function exposed at `/rpc/:name`, mirroring PostgREST v12.
 *
 * - The query string is split between function arguments and result controls
 *   (`ApiRequest/QueryParams.hs:141-161`, `Plan.hs:276-327`).
 * - `GET`/`HEAD` reach any routine whatever its volatility: `getAction`
 *   (`ApiRequest.hs:189-196`) allows them for every `ResourceRoutine`, and the
 *   volatility only picks the transaction mode (`Plan.hs:243-247`). The suite
 *   calls `VOLATILE` fixtures such as `test.getproject` over `GET`
 *   (`RpcSpec.hs:361-367`).
 * - The call is wrapped in a derived table so `select`, filters, `order`,
 *   `limit`/`offset` and `Prefer: count=` apply to its rows
 *   (`QueryBuilder.hs:193-238`).
 * - Argument values are never interpolated into SQL; a `::type` is added only
 *   from a validated PostgreSQL type name (`rpc-types.ts`).
 */
export async function callFunction(
  database: DbHandle,
  schema: SchemaCache,
  name: string,
  query: URLSearchParams,
  body: unknown,
  method: string,
  options: RpcOptions = {},
): Promise<RpcResult> {
  const upper = method.toUpperCase();
  const media = mediaOf(options.contentType ?? null);
  // Aggregates are off unless the server enables them, whatever else the caller
  // passes (`RpcOptions` is wider than the request options).
  const dbAggregates = options.dbAggregates === true;

  // PostgREST answers every method but GET/HEAD/POST on a routine with
  // `PGRST101` (`ApiRequest.hs:183-196`).
  if (upper !== 'GET' && upper !== 'HEAD' && upper !== 'POST') {
    throw new AnygrestError(405, 'PGRST101', `Cannot use the ${upper} method on RPC`);
  }

  const args = {
    ...requestArguments(query, body, media, options.text ?? null, upper, schema, name, dbAggregates),
    ...(options.singleObject === true ? { singleObject: true } : {}),
    ...(options.argumentKeys !== undefined ? { argumentKeys: options.argumentKeys } : {}),
    ...(options.columnKeys !== undefined ? { columnKeys: options.columnKeys } : {}),
    ...(options.text !== null && options.text !== undefined ? { text: options.text } : {}),
    // The `?columns=` list restricts which body keys are arguments; without it
    // every key is one (`Payload.hs:43-48`), so it is left absent.
    ...(columnsOf(query, upper) !== undefined ? { columnKeys: columnsOf(query, upper)! } : {}),
  };
  // Every parameter of the query string is handed to `findProc` as an argument
  // key (`paramKeys = S.fromList $ fst <$> qsParams'`, `Plan.hs:238-241`), and
  // `pRequestFilter` runs over each pair before the routine's volatility
  // matters. With `isRpcRead` a value that is not an operator expression is a
  // plain argument, not an error (`Right <$> pOpExpr pSingleVal <|> pure (Left
  // v)`, `QueryParams.hs:258-272`), so only a `POST` -- where the same
  // parameter is never a read filter -- can reject one.
  if (upper === 'POST') {
    for (const [key, value] of query.entries()) {
      if (isRpcControlKey(key)) continue;
      if (!splitOperator(value)) throw filterParseError(value);
    }
  }
  const match = resolveFunction(schema, name, args, upper);

  // `RETURNS record` with no OUT parameters names no relation: its row shape is
  // unknown until it runs, so the call is read as one JSON value
  // (`funcReturnsSingleComposite`, `QueryBuilder.hs:240`).
  // A `RETURNS TABLE(...)` routine has `pg_catalog.record` as its return type
  // too, but `SchemaCache.hs:407-410` counts any `t,b,o` argument mode as a
  // composite row: `reveal_big_jwt` would otherwise lose every column and
  // answer an empty object.
  const declaresRow = match.fn.returnsRecord === true && (match.fn.tableColumns ?? []).length === 0;
  // `funcReturnsSingle` (`Catalog/Routine.hs:109-112`): the routine answers one
  // row, so `pageCountSelectF` (`Query/SqlFragment.hs:534-538`) reports its total
  // as `1` and the page is never `206`. A `RETURNS record` is `Single (Composite
  // …)` upstream, which `asJsonSingleF` (`Query/SqlFragment.hs:232-236`) sends as
  // one object, never as an array.
  const recordReturn = match.fn.returnsRecord === true;
  const singleRow = match.fn.setReturning !== true;
  // A routine with `OUT`/`INOUT` parameters answers one `record` of them, which
  // `funcReturnsSingleComposite` (`QueryBuilder.hs:240`) reads as the call's own
  // row: the columns are the parameters, whatever type it declares. A single
  // unnamed column has no `pg_attribute` row to name it, so it stays the value
  // it is rather than a row of one column ("returns an object result when
  // there is a single OUT param").
  const unnamedColumn = match.row?.columns.every((column) => column.name === '') === true;
  // `funcReturnsSingle` (`Catalog/Routine.hs:109-112`) reports the row's page
  // count as `1` only when the routine answers a set of them (`returnsSetOf`
  // false); an `OUT`/`INOUT` ``record`` is a single row of its parameters.
  // `funcReturnsSingleComposite` is `Single (Composite _ _)`, so the `Single`
  // half matters as much as the `Composite` half: a `SETOF` routine -- a
  // `RETURNS SETOF record` or `RETURNS TABLE(...)` -- answers many rows, each
  // read as its own row, and is never the call's own single object.
  // A routine that declares an `OUT`/`INOUT` parameter answers one row of its
  // parameters however it spells its return type: `proargmodes` holds `o`/`b`
  // (`single_out_param(5)` declares `integer` yet answers
  // `{"num_plus_one":6}`), and `single_inout_param` only says `integer`.
  // That is `SchemaCache.hs`'s composite test, so it is the row test too.
  const outRow = match.fn.outParam === true;
  const callRow = !declaresRow && outRow && singleRow;
  const table = declaresRow || callRow ? undefined : returnTable(schema, match.fn);
  // `funcReturnsVoid`: a `void` routine answers 204 with no body (`Response.hs`
  // `CallReadPlan`), so its result is never read as rows.
  if ((match.fn.returnType ?? '').toLowerCase() === 'void') {
    const call = buildCall(database, match, schema.schema, 't', true);
    if (options.explain !== undefined) {
      const plan = await options.explain({ sql: call.sql, bindings: call.bindings as readonly unknown[] });
      return { rows: [], scalar: false, void: true, single: true, total: null, plan };
    }
    await database.knex.raw(call.sql, call.bindings as never[]);
    return { rows: [], scalar: false, void: true, single: true, total: null };
  }
  // A scalar is returned as one `pgrst_scalar` column (`QueryBuilder.hs:195-196`),
  // which the read path can filter, order and paginate but not project from. A
  // `SETOF <domain>`/`SETOF <composite>` is read the same way: upstream's
  // `funcReturnsSetOfScalar` covers any `SetOf (Scalar …)`, and a domain name is
  // a scalar type to the catalogue. A `SETOF` of the builtin `record`, whose
  // columns the routine never named, is `SetOf Composite` instead: the call is
  // read as the derived table it already is, and its columns are sent by number
  // (`asJsonF` over `to_json(ROW(...))`).
  const scalarResult = !table;
  const unnamedRows = scalarResult && match.fn.setReturning && (match.fn.returnType ?? '').toLowerCase() === 'record';
  // A routine whose one unnamed parameter is the body is called with that body
  // as-written (`Query/SqlFragment.hs:159-166` binds it with `HE.unknown`, so
  // PostgreSQL's inference picks the overload), and a `json`/`jsonb` one hands
  // back the document it was given. Reading it as the `pgrst_scalar` column
  // would print it through `to_jsonb` and fold every key to lower case, so the
  // call is read as its bare value instead.
  const bodyCall = match.unnamed !== undefined && match.raw !== undefined;
  // `RETURNS TABLE(a text)` is a row per result even though its type is a
  // bare `text`: `funcReturnsSetOfScalar` is `SetOf (Scalar _)`, and a `t`-
  // mode parameter makes it a composite instead (`SchemaCache.hs:407-410`).
  // Read as `pgrst_scalar` it would lose the column name and answer `[null]`.
  const pseudo = scalarResult && !unnamedRows && !bodyCall && match.fn.setReturning ? SCALAR_COLUMN : undefined;
  // The select PostgREST negotiates against is the plan's, which is the default
  // `*` unless the request names other columns (`hasDefaultSelect`,
  // `Plan.hs:257-259`).
  const selectText = (query.get('select') ?? '').trim();
  const negotiation: RpcResult['negotiation'] = {
    ...(table ? { relation: table.name } : {}),
    ...(scalarResult ? { returnType: catalogTypeName(match.fn.returnType) } : {}),
    defaultSelect: selectText === '' || selectText === '*',
  };
  const controls = args.query;
  // The `Range` header's window replaces the query's own `limit`/`offset`
  // (`Plan.hs:1044-1052` addRanges replaces the root `range_`), which is what
  // `RangeSpec.hs:70-130` asserts of a routine.
  const page = {
    ...(options.limit !== undefined ? { limit: options.limit } : controls.limit !== undefined ? { limit: controls.limit } : {}),
    ...(options.offset !== undefined ? { offset: options.offset } : controls.offset !== undefined ? { offset: controls.offset } : {}),
    ...(options.maxRows !== undefined ? { maxRows: options.maxRows } : {}),
  };
  if (args.body.filters) {
    controls.filters = controls.filters
      ? ({ kind: 'logic', operator: 'and', negated: false, children: [controls.filters, args.body.filters] } as typeof controls.filters)
      : args.body.filters;
  }
  if (!table && !pseudo && !unnamedRows && (controls.selectExplicit || controls.filters !== null || controls.orders.length > 0)) {
    // A single scalar has no columns to select, filter or order by. A `SETOF`
    // value keeps a `pgrst_scalar` column upstream (`funcReturnsSetOfScalar`,
    // `Catalog/Routine.hs:119-122`) and is refused by the branch below.
    throw new AnygrestError(
      400,
      'PGRST102',
      `Cannot use 'select', 'order' or filter query parameters on ${schema.schema}.${name}: it does not return a set of rows`,
    );
  }
  if (pseudo && controls.selectExplicit) {
    throw new AnygrestError(
      400,
      'PGRST102',
      `Cannot use 'select' on ${schema.schema}.${name}: a set of scalars has only the '${SCALAR_COLUMN}' column`,
    );
  }

  // A row of `OUT`/`INOUT` parameters is read as one value `pgrst_call`
  // (`QueryBuilder.hs:240`), so it takes the value path too.
  const value = !pseudo && !table;
  // The alias names what the call produces: a scalar reads as `pgrst_scalar`
  // (`QueryBuilder.hs:195-196`) and an `OUT`/`INOUT` row as `pgrst_call`
  // (`:240`); anything else is the derived table's `t`.
  const callAlias = pseudo ? SCALAR_COLUMN : callRow ? 'pgrst_call' : 't';
  // The value path blanks the decoder: an `OUT`/`INOUT` routine's answer is its
  // one row, read as the row's own columns rather than through a decoder.
  // A JSON body's call is a `FROM` item of its own, so it is one value: a
  // scalar or an `OUT` row as the record PostgreSQL returns (`callIt`,
  // `QueryBuilder.hs:216-218`), a row-valued routine as its table.
  const call = buildCall(database, match, schema.schema, callAlias, value);
  const single = options.object === true;

  try {
    if (!table) {
      if (unnamedRows) {
        // `RETURNS SETOF record` without OUT parameters: the routine's columns
        // only exist once it runs, so the derived table's own columns are read and
        // rendered by position (`asJsonF` over `to_json(ROW(...))`). An empty set
        // is `[]` (`asJsonF`'s `coalesce`).
        const names = await unknownColumns(database, call);
        const result = await readCall(
          database,
          call,
          {
            select: controls.select,
            filters: null,
            orders: controls.orders,
            ...(page.limit !== undefined ? { limit: page.limit } : {}),
            ...(page.offset !== undefined ? { offset: page.offset } : {}),
            ...(page.maxRows !== undefined ? { maxRows: page.maxRows } : {}),
            ...(options.count ? { count: options.count } : {}),
            single,
            ...(options.explain ? { explain: options.explain } : {}),
          },
          { name, columns: names.map((column) => ({ name: column })), setReturning: true, unnamed: true },
        );
        return {
          // `buildCall` puts the call in one `t` column, so each row of an
          // unnamed `SETOF record` arrives wrapped in it; its columns are the
          // object's own (`RpcSpec.hs` "returns a setof record type").
          rows: result.rows.map((row: Record<string, unknown>) =>
            typeof row.t === 'object' && row.t !== null && !Array.isArray(row.t)
              ? (row.t as Record<string, unknown>)
              : row,
          ),
          scalar: false,
          void: false,
          single: false,
          negotiation,
          total: result.count ?? null,
          ...(result.plan !== undefined ? { plan: result.plan } : {}),
        };
      }
      if (callRow) {
        // The one object the call answered: its columns are the routine's
        // `OUT`/`INOUT` parameters (`funcReturnsSingleComposite`,
        // `QueryBuilder.hs:240`), and rendering it is what `asJsonSingleF`
        // (`Query/SqlFragment.hs:232-236`) does for one row.
        if (options.explain !== undefined) {
          const plan = await options.explain({ sql: call.sql, bindings: call.bindings as readonly unknown[] });
          return { rows: [], scalar: false, void: false, single: true, negotiation, total: null, plan };
        }
        const rows = await callRows(database, call, match);
        if (single && rows.length !== 1) {
          throw new AnygrestError(
            406,
            'PGRST116',
            'Cannot coerce the result to a single JSON object',
            `The result contains ${rows.length} rows`,
          );
        }
        return {
          rows,
          scalar: false,
          void: false,
          single: true,
          negotiation,
          total: 1,
        };
      }
      if (!pseudo && !unnamedRows) {
        if (options.explain !== undefined) {
          const plan = await options.explain({ sql: call.sql, bindings: call.bindings as readonly unknown[] });
          return { rows: [], scalar: !callRow, void: false, single: true, negotiation, total: null, plan };
        }
        const rows = await rawCall(database, call, match.fn.returnType);
        // A composite-returning function yields no row when it returns NULL
        // (RpcSpec.hs): a singular request needs one row to coerce, and a
        // set-returning one has an empty result.
        // A `NULL` scalar is a value, though: `RETURNS integer` with a NULL
        // body answers `null` (`RpcSpec.hs` "returns null for an integer with
        // null value"), so only a row-valued NULL is dropped.
        const rowValued = match.fn.composite === true || match.fn.returnsRecord === true;
        const found = rows.filter(
          (row) =>
            't' in row
              ? !rowValued || (row.t !== null && row.t !== undefined)
              : Object.values(row).some((value) => value !== null && value !== undefined),
        );
        if (single && found.length !== 1) {
          throw new AnygrestError(
            406,
            'PGRST116',
            'Cannot coerce the result to a single JSON object',
            `The result contains ${found.length} rows`,
          );
        }
        const media = scalarMediaType(match.fn);
        return {
          // A `Single (Composite …)` renders one object (`asJsonSingleF`,
          // `Query/SqlFragment.hs:232-236`); a `Single (Scalar …)` renders its
          // value, which `asJsonSingleF` takes from `pgrst_scalar`.
          ...(found.length > 0 ? { rows: firstRow(oneColumn(match, found)) } : { rows: [] }),
          // `rawCall` wraps the result in its one `t` column, so a
          // `RETURNS record` unwraps it the same way a scalar does.
          // An `OUT`/`INOUT` routine is a row of its parameters rather than a
          // value, however it declares its type (`single_out_param` says
          // `integer` but answers `{"num_plus_one":6}`), so its one row is
          // not flattened to a scalar.
          scalar: !callRow,
          void: false,
          single: true,
          ...(media !== undefined ? { media } : {}),
          negotiation,
          // `funcReturnsSingle` reports its page count as `1`
          // (`pageCountSelectF`, `Query/SqlFragment.hs:534-538`), so a routine
          // that answers one row never renders a `206`.
          total: 1,
        };
      }
      const result = await readCall(
        database,
        call,
        {
          select: [{ kind: 'column', column: '*', alias: '*' }],
          filters: filterForEntity(controls.filters, new Set([SCALAR_COLUMN])),
          orders: controls.orders,
          ...(page.limit !== undefined ? { limit: page.limit } : {}),
          ...(page.offset !== undefined ? { offset: page.offset } : {}),
          ...(page.maxRows !== undefined ? { maxRows: page.maxRows } : {}),
          ...(options.count ? { count: options.count } : {}),
          single,
          ...(options.explain ? { explain: options.explain } : {}),
        },
        scalarTable(match.fn),
      );
      const media = scalarMediaType(match.fn);
      // `funcReturnsSetOfScalar` renders `json_agg(pgrst_scalar)` and coalesces
      // an empty set to `[]` (`asJsonF`, `Query/SqlFragment.hs:239-247`), so a
      // `SETOF` of a domain keeps one value per row instead of a bare value.
      // A `json`/`jsonb` value arrives as its text form, which is the document
      // the routine produced; it is handed on as the JSON body itself.
      const document = isJsonType(match.fn.returnType) ? jsonDocument(match.body?.document) : (value: unknown): unknown => value;
      const rows: Array<Record<string, unknown>> = result.rows.map((row) =>
        match.fn.setReturning ? { t: document(row[SCALAR_COLUMN]) } : scalarRow(row, document),
      );
      return {
        rows,
        scalar: true,
        setScalar: true,
        void: false,
        single: false,
        ...(media !== undefined ? { media } : {}),
        negotiation,
        total: result.count ?? null,
        ...(result.plan !== undefined ? { plan: result.plan } : {}),
      };
    }
    // A filter may name a stored or a computed column of the returned row type.
    const filters = filterForEntity(
      controls.filters,
      new Set([...table.columns.map((column) => column.name), ...(table.computedColumns ?? []).map((computed) => computed.name)]),
    );
    // A composite result read as the rows of the table it names is that
    // table's relation: PostgREST only swaps the read's `from` and
    // `fromAlias` for the call (`Plan.hs` `readPlan`, `<>) r {from = newFrom,
    // fromAlias = newAlias}`), so every embed, filter, order and paging the
    // request writes is resolved by the table read (`readCallEmbeds`).
    const embedded = await readCallEmbeds(
      database,
      schema,
      call,
      table,
      { ...controls, ...(args.query.selectText === undefined ? {} : { selectText: args.query.selectText }) },
      page,
      options,
      singleRow,
      dbAggregates,
    );
    if (embedded !== undefined) return embedded;
    const result = await readCall(
      database,
      call,
      {
        select: controls.select,
        filters,
        orders: controls.orders,
        ...(page.limit !== undefined ? { limit: page.limit } : {}),
        ...(page.offset !== undefined ? { offset: page.offset } : {}),
        ...(page.maxRows !== undefined ? { maxRows: page.maxRows } : {}),
        ...(options.count ? { count: options.count } : {}),
        single,
        ...(options.explain ? { explain: options.explain } : {}),
      },
      table,
      schema,
    );
    // A table-returning call yields rows of its row type whether or not the
    // request is singular: the singular shape (`Response.hs` `CallReadPlan` with
    // a singular `pMedia`) is one object of that row, not a bare scalar, so the
    // orchestrator answers `rows`, not `scalar` (`SingularSpec.hs` "returns a
    // single object for json proc"). The singular 406 is decided on the rows
    // the call yielded (`MainTx.hs:140-145`), which is what `total` carries here.
    //
    // `rsTableTotal` is the count of the whole result -- the derived table's
    // count, not the page's (`QueryBuilder.hs:193-238`) -- so `count=` reports
    // the call's full size as the `Content-Range` denominator
    // (`PostgREST/Response.hs:183-191`).
    //
    // A row that is the call's one object (`funcReturnsSingle`) is rendered as
    // one object (`asJsonSingleF`, `Query/SqlFragment.hs:232-236`): the
    // orchestrator reads `single` for that, and `setScalar` keeps a scalar row
    // (`RETURNS TABLE(id integer)`) an object rather than a bare value.
    const object = table.singleObject === true;
    return {
      rows: result.rows,
      scalar: false,
      ...(object ? { setScalar: true } : {}),
      void: false,
      single: object || singleRow,
      negotiation,
      total: options.count ? result.count : result.rows.length,
      ...(result.plan !== undefined ? { plan: result.plan } : {}),
    };
  } catch (error) {
    if (error instanceof AnygrestError) throw error;
    throw translateDbError(error, database.dialect);
  }
}

/**
 * Merges the query string with the request body. The body of a `POST` is
 * parsed per `Content-Type` (`Payload.hs:41-63`); a JSON body already parsed by
 * the caller is reused so the raw text is not needed for it.
 */
function requestArguments(
  query: URLSearchParams,
  body: unknown,
  media: Media,
  text: string | Uint8Array | null,
  method: string,
  schema: SchemaCache,
  name: string,
  dbAggregates?: boolean,
): RpcArguments {
  const parsed = rpcQueryParameters(query, method !== 'POST', schema, name, dbAggregates);
  if (method !== 'POST') {
    return { schema, name, query: parsed, body: { named: new Map(), raw: null, isJsonObject: false }, media, method };
  }
  // The text the client sent is the document a JSON call binds: a body the
  // caller already parsed is only a fallback, since re-serializing it would
  // rewrite the keys and the numbers.
  const raw = text ?? (media === 'json' && body !== undefined && body !== null ? JSON.stringify(body) : null);
  return { schema, name, query: parsed, body: bodyArguments(raw, media), media, method };
}

/** The `?columns=` list of an invoke (`iColumns`, `Payload.hs:43-48`). */
function columnsOf(query: URLSearchParams, method: string): string[] | undefined {
  if (method !== 'POST') return undefined;
  const columns = query.get('columns');
  if (columns === null) return undefined;
  return columns
    .split(',')
    .map((column) => column.trim().toLowerCase())
    .filter((column, index, all) => column !== '' && all.indexOf(column) === index);
}

/**
 * `funcReturnsSingle` (`Catalog/Routine.hs:109-112`): the routine answers one
 * row rather than a set. A `RETURNS TABLE(...)` declaring a single column is
 * read upstream as one row holding a scalar (`Single (Scalar …)`, `:119-122`),
 * so `asJsonSingleF` sends one object — `{"id":2}`, not `[{"id":2}]`.
 */
function rowsAreSingle(fn: FunctionMeta, columns: Array<{ name: string | null; type: string }>): boolean {
  // A set-returning routine answers many rows whatever its columns are.
  if (fn.setReturning) return false;
  // A row of `OUT`/`INOUT` parameters is one row (`funcReturnsSingle`).
  if (fn.outParam) return true;
  return columns.length === 1;
}

/** A call whose row is its OUT/INOUT parameters results in a single object, not a set (`QueryBuilder.hs:240`). */
export function outParamTable(fn: FunctionMeta): {
  name: string;
  columns: Array<{ name: string; dataType?: string }>;
  setReturning: boolean;
  singleObject: true;
} | undefined {
  if (!fn.outParam || fn.setReturning || (fn.tableColumns ?? []).length === 0) return undefined;
  return {
    name: fn.name,
    columns: (fn.tableColumns ?? []).map((column, index) => ({
      name: column.name ?? `column${index + 1}`,
      dataType: catalogTypeName(column.type),
    })),
    setReturning: false,
    singleObject: true,
  };
}

/**
 * The columns of an OUT/INOUT call, read from `pg_proc`: PostgREST plans the
 * call over `relIdentifier` of the return type, which is where a computed
 * column of the returned table is found (`Plan.hs:238`).
 */
export function outParamWithComputed<T extends { name: string }>(
  table: T,
  schema: Pick<SchemaCache, 'table'>,
): T & { computedColumns?: ComputedColumnMeta[] } {
  const computed = schema.table(table.name)?.computedColumns;
  return computed ? { ...table, computedColumns: computed } : table;
}

/** `pgrst_scalar` — the column a scalar/`SETOF scalar` result is returned as. */
export const SCALAR_COLUMN = 'pgrst_scalar';

/**
 * `format_type` names, mapped back to the catalogue names the serializer keys
 * its conversions on (`bigint` → `int8`, `timestamp with time zone` →
 * `timestamptz`). An already-catalogue name is left alone.
 */
const CATALOG_TYPES: Record<string, string> = {
  bigint: 'int8',
  integer: 'int4',
  smallint: 'int2',
  'double precision': 'float8',
  real: 'float4',
  boolean: 'bool',
  'timestamp with time zone': 'timestamptz',
  'timestamp without time zone': 'timestamp',
  'time with time zone': 'timetz',
  'time without time zone': 'time',
  'character varying': 'varchar',
  'character': 'bpchar',
  decimal: 'numeric',
};

function catalogTypeName(formatted: string): string {
  const type = formatted.trim().toLowerCase().replace(/\s+/g, ' ');
  const array = type.endsWith('[]');
  const base = array ? type.slice(0, -2) : type;
  const mapped = CATALOG_TYPES[base] ?? base;
  return array ? `${mapped}[]` : mapped;
}

/**
 * The media type of a routine's value when it is the body itself: `text`,
 * `xml` and `bytea` are served as `text/plain`, `text/xml` and
 * `application/octet-stream` (`decodeMediaType`, `MediaType.hs:151-186`).
 */
function scalarMediaType(fn: FunctionMeta): string | undefined {
  // `NOT proretset` (`SchemaCache.hs:1064-1080`): a `setof <domain>` has no
  // handler over its domain, so its rows are negotiated as JSON only.
  if (fn.setReturning) return undefined;
  const returnType = (fn.returnType ?? '')
    .toLowerCase()
    .replace(/\[.*\]$/, '')
    .replace(/^(?:"[^"]+"|[a-z_][a-z0-9_$]*)\./, '')
    .replace(/^"(.*)"$/, '$1');
  // A routine whose return type names a media type (`image/png`,
  // `application/vnd.twkb`, `*` + `/` + `*`) answers its value in that type
  // (`decodeMediaType`, `MediaType.hs:151-186`; `SchemaCache.hs:1064-1080`
  // keys the handler on the type itself).
  if (/^[a-z0-9.*+-]+\/[a-z0-9.*+-]+$/.test(returnType)) return returnType === '*/*' ? 'application/octet-stream' : returnType;
  switch (returnType) {
    case 'text':
    case 'text/plain':
      return 'text/plain';
    case 'xml':
    case 'text/xml':
      return 'text/xml';
    case 'bytea':
    case 'application/octet-stream':
      return 'application/octet-stream';
    default:
      return undefined;
  }
}

/** The relation a `RETURNS <relation>` (or a domain over one) names. */
export function returnedRelation(schema: Pick<SchemaCache, 'returnedRelations'>, fn: FunctionMeta): string | undefined {
  const raw = (fn.returnType ?? '').toLowerCase().replace(/^setof\s+/, '');
  return schema.returnedRelations.get(fn.returnType ?? raw) ?? schema.returnedRelations.get(raw);
}

/** The exposed table a composite-typed routine's result is read as. */
export function returnedTable(schema: Pick<SchemaCache, 'returnedRelations' | 'table'>, fn: FunctionMeta) {
  const base = returnedRelation(schema, fn);
  if (base !== undefined) return schema.table(base);
  const raw = (fn.returnType ?? '').toLowerCase().replace(/^setof\s+/, '');
  return schema.table(raw.includes('.') ? raw.slice(raw.lastIndexOf('.') + 1) : raw);
}

/** The single-column table a `SETOF <scalar>` result is read as. */
function scalarTable(fn: FunctionMeta): {
  name: string;
  columns: Array<{ name: string; dataType: string }>;
  setReturning: boolean;
} {
  return {
    name: fn.name,
    columns: [{ name: SCALAR_COLUMN, dataType: catalogTypeName(fn.returnType ?? '') }],
    setReturning: fn.setReturning,
  };
}

/** `{ pgrst_scalar: 1 }` → `{ t: 1 }`, so each row renders as a bare value. */
function scalarRow(
  row: Record<string, unknown>,
  map: (value: unknown) => unknown = (value) => value,
): Record<string, unknown> {
  return { t: map(row[SCALAR_COLUMN]) };
}

/** `true` for a `json`/`jsonb` return type, whose value is its own document. */
function isJsonType(type: string | undefined): boolean {
  return /^(?:pg_catalog\.)?jsonb?$/.test((type ?? '').trim().toLowerCase());
}

/**
 * The document a `json`/`jsonb` routine answers with. A call given the request
 * body as its one argument answers that body itself, so the document the
 * request carried is its result: key spelling and key order included, which
 * neither the text PostgreSQL printed nor a parsed `jsonb` value keeps.
 */
function jsonDocument(body: unknown) {
  return (value: unknown): unknown => {
    if (body !== undefined) return body;
    if (typeof value !== 'string') return value;
    try {
      return JSON.parse(value);
    } catch {
      return value;
    }
  };
}

/**
 * A routine with `OUT`/`INOUT` parameters answers one `record` of them
 * (`funcReturnsSingleComposite`, `QueryBuilder.hs:240`), read as the call's
 * one object. A record of a single unnamed column -- one the catalogue
 * cannot name -- is that value alone, so its only field is the value the
 * result renders (a `RETURNS TABLE(a int)` of one column answers its rows
 * instead, since `pg_attribute` names that column).
 */
function oneColumn(
  match: ProcMatch,
  rows: Array<Record<string, unknown>>,
): Array<Record<string, unknown>> {
  const columns = match.row?.columns;
  // A row of `OUT`/`INOUT` parameters is an object even when it holds one
  // unnamed column: `single_out_param` declares a single `integer` and
  // answers `{"num_plus_one":6}`, so collapsing it to `pgrst_scalar` would
  // drop the column name PostgreSQL gave it.
  if (columns === undefined || columns.length !== 1 || columns[0]!.name !== '' || match.row !== undefined) return rows;
  return rows.map((row) => {
    const value = Object.values(row)[0];
    return { [SCALAR_COLUMN]: value };
  });
}

/** `[s]` or `[]`: a `RETURNS NULL` single row drops its empty row. */
function firstRow(rows: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
  return rows.length > 0 ? [rows[0]!] : [];
}

/**
 * The exposed table a function returns rows of (columns can be projected).
 */
export function returnTable(
  schema: SchemaCache,
  fn: FunctionMeta,
): {
  name: string;
  columns: Array<{ name: string; dataType?: string }>;
  computedColumns?: ComputedColumnMeta[];
  /** Whether the call returns a set (so an all-NULL row is still a row). */
  setReturning: boolean;
  /** The call's row is one object (`funcReturnsSingle`), not a set. */
  singleObject?: boolean;
} | undefined {
  if (!fn.setReturning && !fn.composite) return undefined;
  // `RETURNS TABLE(...)` declares its columns instead of naming a table: its
  // row type is the anonymous `pg_catalog.record` — or, for a one-column
  // declaration, the column's own type ``format_type`` reports — and the
  // columns come from the function's OUT parameters, so the read projects them
  // by name.
  // A composite-typed result whose type is one of the schema's relations (or a
  // domain over one) is read as that relation's rows:
  // `SchemaCache.hs:407-410` maps the return type to a `Composite` of the
  // relation, and `Plan.hs:600-608` only swaps the read's `from`.
  const compositeRelation = fn.composite && !fn.outParam ? returnedTable(schema, fn) : undefined;
  if (compositeRelation) {
    return {
      name: compositeRelation.name ?? fn.name,
      columns: compositeRelation.columns,
      computedColumns: compositeRelation.computedColumns ?? [],
      setReturning: fn.setReturning,
      ...(rowsAreSingle(fn, fn.tableColumns ?? []) ? { singleObject: true as const } : {}),
    };
  }
  // A `RETURNS TABLE(...)` routine has `record` as its return type, or -- when
  // it declares a single column -- that column's own type, and the columns come
  // from its OUT parameters either way (`SchemaCache.hs:407-410`).
  if (fn.returnType.trim().toLowerCase() === 'record' || (fn.tableColumns ?? []).length > 0) {
    return {
      name: fn.name,
      columns: (fn.tableColumns ?? []).map((column, index) => ({
        // An unnamed OUT parameter is addressed by its ordinal (`column1`, …).
        name: column.name ?? `column${index + 1}`,
        // The catalog type name: the serializer keys its conversions on it
        // (`int8`, not the formatted `bigint`).
        dataType: catalogTypeName(column.type),
      })),
      setReturning: fn.setReturning,
      // A row of `OUT`/`INOUT` parameters (or a one-column `RETURNS TABLE`) is
      // the call's own row: `funcReturnsSingleComposite` reads it as
      // `pgrst_call` and `asJsonSingleF` sends one object, not an array of one.
      ...(rowsAreSingle(fn, fn.tableColumns ?? []) ? { singleObject: true as const } : {}),
    };
  }
  const raw = (fn.returnType ?? '').toLowerCase().replace(/^setof\s+/, '');
  // `returnType` is `format_type(...)`: unqualified inside `search_path`, but
  // `schema.table` when the schema is not on it.
  const name = raw.includes('.') ? raw.slice(raw.lastIndexOf('.') + 1) : raw;
  // A domain over a relation's row type is that relation: `getproject_domain`
  // returns `test.projects_domain`, and the call is read as the rows of
  // `projects` (`returnTable` reduces the return type before it looks the
  // relation up). The catalogue keys it by `format_type`'s own spelling.
  const base = returnedRelation(schema, fn);
  const table = schema.table(name) ?? (base === undefined ? undefined : schema.table(base));
  if (table) {
    return {
      name: table.name ?? name,
      columns: table.columns,
      computedColumns: table.computedColumns ?? [],
      setReturning: fn.setReturning,
    };
  }
  // An OUT/INOUT routine (`single_out_param`, `many_inout_params`) has no
  // relation of its own: its row is the OUT columns (`QueryBuilder.hs:195-196`
  // reads `pgrst_call.*`), which `pg_proc` reports as `tableColumns`.
  const out = outParamTable(fn);
  return out ? outParamWithComputed(out, schema) : undefined;
}

/**
 * A call whose result has a table's row type is read as that table's rows:
 * PostgREST reduces the return type to the relation it names and only swaps
 * the read's `from` and `fromAlias` for the call itself
 * (`Plan.hs:600-608`: `<> r {from = newFrom, fromAlias = newAlias}`), so an
 * embed, a filter, an order and a paging term of the request are all resolved
 * by the ordinary table read, over the rows the call produced.
 *
 * `undefined` when the request embeds nothing that only that relation can
 * resolve: the call is then read by `readCall` exactly as it always was.
 */
async function readCallEmbeds(
  database: DbHandle,
  schema: SchemaCache,
  call: { sql: string; bindings: readonly unknown[] },
  table: { name: string; setReturning?: boolean; singleObject?: boolean },
  controls: {
    select: SelectNode[];
    filters: FilterNode | null;
    orders: OrderNode[];
    /** The read plan's own parameters, present on `GET`/`HEAD` (see `RpcQuery`). */
    readSearch?: URLSearchParams;
    /** The `select` as the request wrote it (`RpcQuery.selectText`). */
    selectText?: string;
  },
  page: { limit?: number; offset?: number; maxRows?: number },
  options: RpcOptions,
  /** `funcReturnsSingle`: the call answers one composite, sent as one object. */
  singleRow: boolean,
  dbAggregates: boolean,
): Promise<RpcResult | undefined> {
  // A `SETOF` and a single composite are read the same way: the call's rows are
  // the relation's rows either way.
  if (table.singleObject === true) return undefined;
  const rowType = schema.table(table.name);
  if (!rowType) return undefined;
  const select = controls.select;
  // A computed relationship is joined by `readCall` over the derived table it
  // already reads (`computedEmbed`), so it needs no relation of the schema.
  const embedded = select.filter(
    (node) => node.kind === 'relation' && computedEmbed(schema, rowType, node, database) === undefined,
  );
  if (embedded.length === 0) return undefined;
  const columns = new Set([
    ...rowType.columns.map((column) => column.name),
    ...(rowType.computedColumns ?? []).map((computed) => computed.name),
  ]);
  // The call's rows are the relation's rows, so the request is planned as the
  // ordinary read of that relation (`Plan.hs:600-608` only swaps `from` and
  // `fromAlias`): `clients.id=eq.1` becomes a filter of the `clients` embed
  // instead of a column of the derived table. The routine's own arguments are
  // not part of that plan (`rpcReadSearch`).
  const planned =
    controls.readSearch === undefined
      ? undefined
      : parseReadQuery(
          schema.table(rowType.name) ? rowType.name : schema.schema,
          callReadSearch(controls),
          undefined,
          schema,
          { dbAggregates },
        );
  const filters = filterForEntity(planned === undefined ? controls.filters : planned.filters, columns);
  const result = await executeRead(
    database,
    schema,
    rowType.name,
    {
      table: rowType.name,
      select,
      filters: null,
      orders: [],
      ...(planned?.embeddings === undefined ? {} : { embeddings: planned.embeddings }),
    },
    {
      select,
      filters,
      orders: controls.orders,
      ...(planned?.ambientFilters === undefined ? {} : { ambientFilters: planned.ambientFilters }),
      ...(planned?.ambientFilterPaths === undefined ? {} : { ambientFilterPaths: planned.ambientFilterPaths }),
      source: { sql: call.sql, bindings: call.bindings },
      ...(page.limit !== undefined ? { limit: page.limit } : {}),
      ...(page.offset !== undefined ? { offset: page.offset } : {}),
      ...(page.maxRows !== undefined ? { maxRows: page.maxRows } : {}),
      ...(options.count ? { count: options.count } : {}),
      ...(options.explain ? { explain: options.explain } : {}),
      ...(dbAggregates ? { dbAggregates: true } : {}),
    },
  );
  return {
    rows: result.rows,
    ...(result.plan !== undefined ? { plan: result.plan } : {}),
    scalar: false,
    void: false,
    // A call that answers one composite (`singleRow`) sends that row as one
    // object, whatever the embed made of it (`asJsonSingleF`).
    single: singleRow,
    negotiation: { relation: rowType.name, defaultSelect: false },
    total: result.count ?? result.rows.length,
  };
}

/**
 * The parameters of the result's own read plan, for a call.
 *
 * `readSearch` is the request minus the routine's arguments (`rpcReadSearch`)
 * and it already carries the `select` the request wrote. That one is replaced
 * rather than shadowed: a query string may hold a parameter twice and `get`
 * reads the first, so an appended `select` would be the one the parse ignores.
 */
function callReadSearch(controls: { readSearch?: URLSearchParams; selectText?: string }): URLSearchParams {
  const read = controls.readSearch ?? new URLSearchParams();
  if (controls.selectText === undefined) return read;
  const search = new URLSearchParams();
  for (const [key, value] of read.entries()) {
    if (key !== 'select') search.append(key, value);
  }
  search.append('select', controls.selectText);
  return search;
}

/** The PostgreSQL type of every argument, for the OpenAPI document. */
export function argumentTypes(fn: FunctionMeta): string[] {
  return fn.arguments.map((argument) => typeOf(argument) ?? 'unknown');
}

/**
 * The columns a `RETURNS SETOF record` call yields: the routine names none, so
 * PostgreSQL invents them (`column1`, `column2`, …) and they are only known
 * after the statement ran. One row is fetched with `LIMIT 1` to read the
 * driver's field names.
 */
async function unknownColumns(
  database: DbHandle,
  call: { sql: string; bindings: unknown[] },
): Promise<string[]> {
  const result = (await database.knex.raw(`${call.sql} limit 1`, call.bindings as never[])) as unknown;
  const rows =
    Array.isArray(result) && Array.isArray(result[0]) ? result[0] : ((result as { rows?: unknown[] })?.rows ?? result);
  const first = (Array.isArray(rows) ? rows[0] : undefined) as Record<string, unknown> | undefined;
  if (first === undefined || first === null) return [];
  return Object.keys(caseInsensitiveKeys(first) as Record<string, unknown>);
}

/**
 * Runs a call whose result is not a set of rows (`TaskRow`/`ScalarRow` in
 * `QueryBuilder.hs:196`, `:214-217`). The driver decodes a `record` out
 * parameter into whatever column it likes, and a scalar into `t`, so the
 * values are read from the result's text form (`scalar`/`text`) instead.
 */
/**
 * The driver's rows of a `buildCall` statement, one object per row: an
 * alias the call put its result under is unwrapped, and an engine that
 * folds an unquoted alias to upper case (`oracle`) is read case-insensitively.
 */
async function callResult(database: DbHandle, call: { sql: string; bindings: unknown[] }): Promise<unknown[]> {
  const result = (await database.knex.raw(call.sql, call.bindings as never[])) as unknown;
  // mysql2 answers `[rows, fields]`; `pg` answers `rows`; tedious and oracledb
  // answer `{ rows }`.
  const rows =
    Array.isArray(result) && Array.isArray(result[0]) ? result[0] : ((result as { rows?: unknown[] })?.rows ?? result);
  return Array.isArray(rows) ? rows : [];
}

/**
 * The answer of an `OUT`/`INOUT` routine: one row whose fields are its
 * parameters, in declaration order (`funcReturnsSingleComposite`,
 * `QueryBuilder.hs:240`). PostgreSQL prints that record as `json` for a
 * routine that declares it, and as its text form `(1,two,t)` otherwise --
 * where a `text` field is bare and every other one is quoted (`record_out`).
 */
async function callRows(
  database: DbHandle,
  call: { sql: string; bindings: unknown[] },
  match: ProcMatch,
): Promise<Record<string, unknown>[]> {
  const columns = match.row?.columns ?? [];
  return (await callResult(database, call)).map((row) => {
    const value = foldedEntry(row, 'pgrst_call');
    if (value === null || value === undefined) return {};
    if (typeof value !== 'string') {
      if (typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
      return {};
    }
    // A record of a single column is printed as that column's own value
    // (`single_out_param` answers its `OUT` as an `integer`), and that value is
    // the row's one column; `record_out` always writes a record as `(…)`.
    const text = value.trim();
    const record = (match.fn.returnType ?? '').trim().toLowerCase() === 'record';
    if (columns.length === 1 && !(record || (text.startsWith('(') && text.endsWith(')')))) {
      return { [columns[0]!.name]: parseJson(text) };
    }
    // `to_jsonb(record)::text` prints the routine's declaration order, which is
    // not the order PostgreSQL reports the columns in (`many_out_params`
    // answers `my_json, num, str`); the object itself is the answer.
    if (text.startsWith('{')) {
      const parsed = parseJson(text);
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    }
    if (text.startsWith('(') && text.endsWith(')')) {
      const named: Record<string, unknown> = {};
      recordFields(text.slice(1, -1)).forEach((field, index) => {
        const name = columns[index]?.name ?? '';
        if (name !== '') named[name] = field;
      });
      return named;
    }
    return {};
  });
}

/**
 * The fields `record_out` wrote: a quoted field is `""`-escaped text and an
 * unquoted one is a bare `text` / `bool` / `null`.
 */
function recordFields(text: string): unknown[] {
  const fields: unknown[] = [];
  let index = 0;
  while (index <= text.length) {
    if (text[index] === '"') {
      let value = '';
      index += 1;
      while (index < text.length) {
        if (text[index] === '"') {
          if (text[index + 1] === '"') {
            value += '"';
            index += 2;
            continue;
          }
          index += 1;
          break;
        }
        value += text[index];
        index += 1;
      }
      fields.push(value.startsWith('{') || value.startsWith('[') ? parseJson(value) : value);
    } else {
      const comma = text.indexOf(',', index);
      const end = comma < 0 ? text.length : comma;
      const bare = text.slice(index, end);
      fields.push(bare === '' ? null : bare);
      index = end;
    }
    if (text[index] === ',') index += 1;
    else break;
  }
  return fields;
}

/**
 * The result row's own key, folded without regard to case (`Oracle` reports an
 * unquoted alias upper-case). Only the row's key is folded: the value it holds
 * is the routine's JSON, which the client reads verbatim, so a nested key keeps
 * the spelling the routine chose (`{"fullName": "x"}` must not become
 * `{"fullname": "x"}`). `caseInsensitiveKeys` recurses, so it would fold the
 * value too and cannot be used here.
 */
function foldedEntry(row: unknown, key: string): unknown {
  for (const [name, entry] of Object.entries((row ?? {}) as Record<string, unknown>)) {
    if (name.toLowerCase() === key) return entry;
  }
  return undefined;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

async function rawCall(
  database: DbHandle,
  call: { sql: string; bindings: unknown[] },
  /** The routine's return type, whose JSON form a scalar result takes. */
  returnType?: string,
): Promise<Record<string, unknown>[]> {
  // `buildCall(…, value)` returns one `t` column holding the call's result as
  // JSON, so the driver always has a value it can decode.
  return (await callResult(database, call)).map((row) => {
    // Oracle folds an unquoted alias to upper case, so its `t` column arrives
    // as `T`; the other drivers keep the alias as written.
    const value = foldedEntry(row, 't');
    // `null` is kept so the caller can tell "the routine returned NULL" from
    // "the routine returned nothing".
    if (value === null) return { t: null };
    if (value === undefined) return {};
    // Only a composite arrives as JSON text; a scalar is the value itself.
    // A range like `[10,20)` starts with `[` but is not JSON, so the text is
    // only parsed when it really is a JSON object or array.
    let parsed: unknown = value;
    if (typeof value === 'string' && /^\s*[[{]/.test(value)) {
      try {
        parsed = JSON.parse(value);
      } catch {
        parsed = value;
      }
    }
    // A NULL composite arrives as an object whose members are all null.
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const entries = Object.values(parsed as Record<string, unknown>);
      if (entries.length > 0 && entries.every((entry) => entry === null)) return { t: null };
      // The row's own keys stand: a quoted column (`"SSN"`) keeps its
      // spelling, and only an engine that wrote them in another case is
      // read case-insensitively below.
      return { t: parsed as Record<string, unknown> };
    }
    // A scalar takes the JSON form of its declared return type: the `pg`
    // driver hands `int8` (CockroachDB's `integer`) back as text, which
    // PostgREST would render as a number. A composite/composite-like type has
    // no conversion here and `serializeValue` leaves it untouched.
    if (returnType !== undefined) parsed = serializeValue({ dataType: returnType }, parsed);
    return { t: parsed };
  });
}

