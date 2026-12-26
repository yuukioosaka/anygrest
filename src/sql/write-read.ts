/**
 * The response of a write (status, `Location`, `Content-Range`,
 * `Preference-Applied`, and whether a body is sent), decided from what the
 * write layer reports.
 *
 * PostgREST builds it in `Response.hs` (`actionResponse`, per mutation kind)
 * and its `Preference-Applied` value in `ApiRequest/Preferences.hs`
 * (`prefAppliedHeader`). `src/app.ts` owns the header assembly; this module is
 * the data it consumes, so the decisions live in the write layer, are engine
 * independent and can be tested directly.
 */
import { capabilitiesOf } from '../dialects/registry.js';
import type { ConditionNode, FilterNode, PreferOptions, QueryAST, SelectNode } from '../query/ast.js';
import type { TableMeta } from '../db/schema.js';
import { AnygrestError } from '../errors.js';
import { valueOf } from './values.js';

/** What `Prefer: return=` asked for. PostgREST's default is `minimal`. */
export type Representation = 'full' | 'headers-only' | 'minimal';

/**
 * The `Prefer` header as `parsePrefer` now records it. Kept as a local alias so
 * the write layer and the request layer share one shape.
 */
export type WritePreferences = PreferOptions;

/**
 * `Error.hs:190,211` `SingularityError n`: a `vnd.pgrst.object` request whose
 * result does not hold exactly one row (the `406 PGRST116` body).
 */
export function singularityError(rows: number): AnygrestError {
  return new AnygrestError(
    406,
    'PGRST116',
    'Cannot coerce the result to a single JSON object',
    `The result contains ${rows} rows`,
  );
}

/**
 * `MainTx.hs:140-145`: a singular request whose query total is not 1 fails
 * after its main statement, which aborts the transaction. Every write applies
 * this check -- `MutationCreate`, `MutationUpdate` and `MutationDelete` alike
 * and whatever `return=` asks for (`SingularSpec.hs` "raises an error
 * regardless of return=minimal"), before the row count is turned into a style
 * of answer.
 */
export function assertSingular(prefer: WritePreferences, rows: number): void {
  const singular = prefer.acceptSingular === 'singular' || prefer.acceptSingular === 'singular-strip';
  if (singular && rows !== 1) throw singularityError(rows);
}

/** The value `Prefer: return=` asked for. */
export function representationOf(prefer: WritePreferences): Representation {
  if (prefer.returnRepresentation) return 'full';
  if (prefer.returnHeadersOnly) return 'headers-only';
  return 'minimal';
}

/** The write kinds whose response this module decides. */
export type WriteKind = 'insert' | 'update' | 'delete' | 'replace';

/** What a write function reports beyond its rows. */
export interface WriteOutcome {
  rows: Record<string, unknown>[];
  /** The rows written (the `Content-Range` total when the count is requested). */
  count: number | null;
  /** An insert created a row (`201`) rather than updating one or none (`200`). */
  created?: boolean;
  /**
   * The `RETURNING` row of a write without a body (`rows` is then empty): a
   * `return=headers-only` insert names its primary key in the `Location`
   * (`SqlFragment.hs:255-266`), which needs the keys the statement returned.
   */
  locationRow?: Record<string, unknown>;
}

export interface WriteResponseInput {
  /** The insert wrote a row: `201` rather than `200` (`Response.hs:108-118`). */
  created?: boolean;
  /**
   * An update that names no column wrote nothing (`false`): its `Content-Range`
   * is `*​/total`, not the range of the rows it matched.
   */
  wroteColumns?: boolean;
  kind: WriteKind;
  table: TableMeta;
  prefer: WritePreferences;
  /** The requested `on_conflict` columns (an insert's conflict target). */
  onConflict?: string[];
  outcome: WriteOutcome;
  dialect: string;
  /** The request's query string, for `Content-Location` (`PUT`). */
  search?: URLSearchParams | string;
}

export interface WriteResponse {
  status: number;
  /** `Preference-Applied`, or `null` when no recognized preference applies. */
  preferenceApplied: string | null;
  /** `Location`, or `null` (not a single-row create with a primary key). */
  location: string | null;
  /** `Content-Location` (`PUT` only), or `null`. */
  contentLocation: string | null;
  /** `Content-Range`, or `null` when the count was not requested. */
  contentRange: string | null;
  /** `true` sends the rows as the body, `false` sends an empty one. */
  sendBody: boolean;
  /** `true` with `sendBody`: the body is `application/json; charset=utf-8`. */
  sendContentType: boolean;
}

/**
 * `Response.hs:113-118` (`isInsertIfGTZero`): every insert answers `201`
 * except a `merge-duplicates` upsert that inserted nothing (`200`). An
 * `ignore-duplicates` payload whose rows all conflict inserted nothing either,
 * but PostgREST still answers `201` for it (`UpsertSpec.hs` "succeeds if not a
 * single resource is created"), and so does an empty payload; only
 * `merge-duplicates` carries the "inserted nothing" signal, which is how
 * `created` decides it for the upsert that does.
 */
function insertStatus(input: WriteResponseInput): number {
  const created = input.created ?? input.outcome.created === true;
  if (!created && input.prefer.resolution === 'merge-duplicates') return 200;
  return 201;
}

/**
 * Decides the response of a write from what the write reported.
 *
 * Status (`Response.hs:88-215`):
 * - insert (POST): `201`, or `200` when a `merge-duplicates` upsert did not
 *   insert (`Response.hs:115-123`). `return=representation` answers with the
 *   rows; `return=headers-only` and `return=minimal` answer an empty body.
 * - update / delete: `200` with a body for `return=representation`, `204`
 *   (empty body, no `Content-Type`) otherwise (`Response.hs:127-146`,
 *   `157-180`).
 * - insert-or-replace (PUT, `MutationSingleUpsert`): `201` when it inserted,
 *   `200` when it replaced; only `return=representation` has a body, the other
 *   values answer `204` (`Response.hs:148-164`).
 */
export function writeResponse(input: WriteResponseInput): WriteResponse {
  const representation = representationOf(input.prefer);
  const body = representation === 'full';

  let status: number;
  switch (input.kind) {
    case 'insert':
      status = insertStatus(input);
      break;
    case 'replace':
      status = body ? (input.outcome.created === true ? 201 : 200) : 204;
      break;
    default:
      status = body ? 200 : 204;
  }

  const contentRange = input.kind === 'replace' ? null : contentRangeHeader(input);
  return {
    status,
    preferenceApplied: preferenceAppliedHeader(input),
    location: locationHeader(input),
    contentLocation: input.kind === 'replace' ? contentLocationHeader(input) : null,
    contentRange,
    sendBody: body,
    sendContentType: body,
  };
}

/**
 * `Content-Range` (`RangeQuery.hs:contentRangeH`, `Preferences.hs:shouldCount`):
 * only for `count=exact|estimated`, never for `count=planned`.
 * - insert: `contentRangeH 1 0` with the written rows as its total
 *   (`Response.hs:108-110`): `fromInRange` is `1 <= 0`, so the range is always
 *   a star, whatever the body returned;
 * - delete: `contentRangeH 1 0` of the deleted rows (`Response.hs:168`), a star
 *   range too;
 * - update: the rows it wrote (`0 (total-1)`, `Response.hs:132`), or a star
 *   range when its patch names no column;
 * - insert-or-replace: none (`Response.hs:148-164` sends no `Content-Range`).
 */
function contentRangeHeader(input: WriteResponseInput): string | null {
  // The header is sent on every update and delete, whether or not a count was
  // asked for (`Response.hs:132,168` put `contentRangeH` in the header list
  // unconditionally); an insert sends it only when the count was requested
  // (`catMaybes` with `if shouldCount … then Just rsQueryTotal else Nothing`,
  // `Response.hs:108-113`). Only the total is gated either way: `shouldCount`
  // leaves it out for `count=planned` and for no preference at all, which
  // `outcome.count` being `null` already says.
  if (input.kind === 'replace') return null;
  const total = input.outcome.count;
  // `shouldCount` (`Preferences.hs:245-247`): only `exact` and `estimated`
  // put a total in the header, `planned` and no preference star it.
  const countRequested = input.prefer.count === 'exact' || input.prefer.count === 'estimated';
  // An insert is `contentRangeH 1 0` (`Response.hs:108-110`): `fromInRange` is
  // `1 <= 0`, so the range is a star whatever the body returned, including an
  // insert whose `?columns=` list makes the rows read back. A delete is
  // `contentRangeH 1 0` too (`Response.hs:168`) and for the same reason
  // (`DeleteSpec.hs:20-29,52`). An update is `0 (total-1)`, which names the
  // rows it wrote; a request that asked for no count leaves both bounds to the
  // `Nothing` branch (`0 (-1)`, i.e. `*`), whatever the patch did
  // (`UpdateSpec.hs:176-181`, `0-0/*` for one row).
  if (input.kind === 'insert' || input.kind === 'delete') {
    // A delete without `count=` stars its total (`DeleteSpec.hs:18-29` `*/*`,
    // the counted form at `:32-41` `*/1`); an insert's total is the rows it
    // wrote, which `shouldCount` gates the same way.
    return `*/${countRequested && total !== null ? total : '*'}`;
  }
  // `rsQueryTotal` is `shouldCount`'s, so an update that asked for no count
  // renders `0-0/*` for the one row it wrote (`UpdateSpec.hs:82,117,136`) and
  // `*/*` when the count is absent altogether.
  if (total === null) return '*/*';
  if (input.wroteColumns === false) return `*/${total}`;
  const returned = Math.max(input.outcome.rows.length, total);
  return `${returned > 0 ? `0-${returned - 1}` : '*'}/${countRequested ? total : '*'}`;
}

/**
 * `Location` (`Response.hs:99-107`, `Query/Statements.hs:65-78`,
 * `SqlFragment.hs:255-266`): `/table?pk=eq.value` for every primary key column,
 * URL-encoded like a query string. PostgREST sends it only for a create with
 * `return=headers-only` (`locationF`), only for exactly one row, and only when
 * the row carries the primary key; a PK-less table or a view gets none.
 */
function locationHeader(input: WriteResponseInput): string | null {
  if (input.kind !== 'insert') return null;
  if (representationOf(input.prefer) !== 'headers-only') return null;
  if (input.created === false || (input.created === undefined && input.outcome.created === false)) return null;
  const row = input.outcome.rows.length === 1
    ? input.outcome.rows[0]!
    : input.outcome.locationRow;
  if (row === undefined) return null;
  return renderLocation(input.table, row, input.dialect);
}

/**
 * `Location` of a `return=headers-only` insert (`Query/Statements.hs:65-78`,
 * `SqlFragment.hs:255-266`): PostgREST reads the row of the insert's result set
 * — the `RETURNING` columns — and names every primary key column the row
 * carries; a key column left out of that set, or `NULL`, is skipped, and a
 * composite primary key qualifies all of its non-`NULL` columns.
 */
export function insertLocation(
  table: Pick<TableMeta, 'name' | 'primaryKey'>,
  rows: Record<string, unknown>[],
  dialect: string,
): string | null {
  const keys = table.primaryKey;
  if (keys.length === 0 || rows.length !== 1) return null;
  const row = rows[0]!;
  const parts: string[] = [];
  for (const key of keys) {
    const value = valueOf(row, key);
    // A key column the insert's result set does not carry is skipped, but one
    // it carries as `NULL` is `col=is.null` (`Query/SqlFragment.hs:261`).
    if (value === undefined) continue;
    parts.push(value === null
      ? `${encodeURIComponent(key)}=is.null`
      : `${encodeURIComponent(key)}=eq.${encodeURIComponent(renderLocationValue(value, dialect))}`);
  }
  if (parts.length === 0) return null;
  return `/${encodeURIComponent(table.name)}?${parts.join('&')}`;
}

/**
 * `Content-Location` of a `PUT` (`Response.hs:72-75`): the resource path with
 * the request's query string in canonical (alphabetical) order
 * (`QueryParams.hs`: "the canonical representation of the query string has
 * parameters sorted alphabetically").
 */
function contentLocationHeader(input: WriteResponseInput): string {
  const search = typeof input.search === 'string' ? new URLSearchParams(input.search) : input.search;
  const entries = search
    ? [...search.entries()].sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    : [];
  const query = entries.map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`).join('&');
  return `/${input.table.name}${query ? `?${query}` : ''}`;
}

/** `/table?pk=eq.value&…` for a row's primary key values, or `null`. */
function renderLocation(table: TableMeta, row: Record<string, unknown>, dialect: string): string | null {
  const keys = table.primaryKey;
  if (keys.length === 0) return null;
  const parts: string[] = [];
  for (const key of keys) {
    const value = valueOf(row, key);
    // `locationF` renders a key it has no value for as `col=is.null`
    // (`coalesce('eq.' || value, 'is.null')`, `Query/SqlFragment.hs:261`), so a
    // row whose composite key has a `NULL` column still gets a `Location`
    // (`InsertSpec.hs:942` "should not throw and return location header when a
    // PK is null").
    parts.push(value === null || value === undefined
      ? `${encodeURIComponent(key)}=is.null`
      : `${encodeURIComponent(key)}=${encodeURIComponent(`eq.${renderLocationValue(value, dialect)}`)}`);
  }
  return `/${encodeURIComponent(table.name)}?${parts.join('&')}`;
}

function renderLocationValue(value: unknown, dialect: string): string {
  if (typeof value === 'boolean') return capabilitiesOf(dialect).locationBooleanDigits ? String(Number(value)) : String(value);
  if (value instanceof Date) return value.toISOString();
  return String(value);
}

/**
 * `Preference-Applied` (`Preferences.hs:174-192`, restricted by
 * `responsePreferences`, `Response.hs:277-302`), in the order `prefsVals`
 * lists them (`Preferences.hs:180-192`):
 * - `resolution=…` — inserts only, and only with a conflict target (a primary
 *   key or `on_conflict=`);
 * - `missing=…` — inserts and updates only, when it was asked for;
 * - `return=representation|headers-only` — a mutation, when it was asked for
 *   (never `return=minimal`, never the default, never `return=*`);
 * - `count=…` — when it was asked for;
 * - `tx=…` — when `db-tx-allow-override` let it apply;
 * - `handling=…` — as asked.
 */
function preferenceAppliedHeader(input: WriteResponseInput): string | null {
  const prefer = input.prefer;
  const parts: string[] = [];
  const resolutionApplies = input.kind === 'insert'
    && prefer.resolution !== null
    && (input.table.primaryKey.length > 0 || (input.onConflict?.length ?? 0) > 0);
  if (resolutionApplies) parts.push(`resolution=${prefer.resolution}`);

  // `missing=` reaches the header for an insert or an update when it was sent
  // (`Response.hs:291-294`).
  if ((input.kind === 'insert' || input.kind === 'update') && prefer.missingPreference !== undefined) {
    parts.push(`missing=${prefer.missing}`);
  }
  // `responsePreferences` keeps `preferRepresentation` for every mutation
  // (`Response.hs:287-289`), a `PUT` included. What is echoed is what was
  // asked for: an explicit `return=minimal` is named
  // (`UpdateSpec.hs` "gives a 204 when using return=minimal"), and a request
  // that sent no `return=` at all names nothing.
  const representation = representationOf(prefer);
  if (representation === 'full') parts.push('return=representation');
  else if (representation === 'headers-only') parts.push('return=headers-only');
  else if (prefer.returnMinimal) parts.push('return=minimal');
  // `prefsVals` puts `count=` ahead of `tx=` (`Preferences.hs:180-192`), so a
  // `Prefer: count=exact, tx=commit` names them in that order
  // (`UpdateSpec.hs:131` "can update multiple items").
  if (prefer.count) parts.push(`count=${prefer.count}`);
  // `preferTransaction` is already cleared by the caller when
  // `db-tx-allow-override` is off (`Preferences.hs:135` `fromHeaders`).
  if (prefer.transaction) parts.push(`tx=${prefer.transaction}`);
  if (prefer.handling) parts.push(`handling=${prefer.handling}`);
  return parts.length > 0 ? parts.join(', ') : null;
}

/**
 * The insert-or-replace (`PUT`) checks PostgREST applies before writing
 * (`Plan.hs:1104-1133`): `limit` / `offset` are rejected (`PGRST114`), the
 * filters must be a flat `AND` of `eq`s on all and only the primary key columns
 * (`PGRST105`, which a PK-less table fails too), and the payload must agree
 * with them on the key (`PGRST115`).
 *
 * The filter check runs here, before the request's filters are resolved
 * against the schema cache: PostgREST plans the update before it reads the
 * filters (`Plan.hs:1104-1133` `MutationSingleUpsert` only inspects
 * `qsFilters`), so a PUT whose key filter is not an `eq` is refused with
 * `PGRST105` even when it also names a column the table lacks
 * (`UpsertSpec.hs` "rejects every other filter than pk cols eq's",
 * `?id=not.eq.Java` and `?id=in.(Go)`).
 */
export function assertReplaceRequest(
  table: TableMeta,
  query: QueryAST,
  rows: Record<string, unknown>[],
  caseInsensitive = false,
): void {
  if (query.limit !== undefined || query.offset !== undefined) {
    throw replaceError(400, 'PGRST114', 'limit/offset querystring parameters are not allowed for PUT');
  }
  const keys = table.primaryKey;
  const root = topLevelConditions(query.filters);
  // Engines that fold identifiers (`isCaseInsensitive`: Oracle, SQL Server)
  // report the key as their catalog spells it (`NAME`), while the filter
  // carries the request's spelling (`?name=eq.Go`).
  const columnOf = (name: string): string => {
    if (!caseInsensitive) return name;
    const folded = name.toLowerCase();
    return table.columns.find((column) => column.name.toLowerCase() === folded)?.name ?? name;
  };
  const filterColumns = root.map((node) => columnOf(node.column));
  const filtered = new Set(filterColumns);
  const expected = new Set(keys);
  const same =
    keys.length > 0
    && filtered.size === expected.size
    && [...expected].every((key) => filtered.has(key))
    && root.length === keys.length
    && root.every((node) => node.operator === 'eq');
  if (!same) {
    throw replaceError(405, 'PGRST105', "Filters must include all and only primary key columns with 'eq' operators");
  }
  const filters = root as Array<FilterNode & { kind: 'condition' }>;
  const [first = {}] = rows;
  for (const key of keys) {
    const filter = filters.find((node) => columnOf(node.column) === key)!;
    const value = valueOf(first, key);
    if (value !== undefined && String(value) !== String(filter.value)) {
      throw replaceError(400, 'PGRST115', 'Payload values do not match URL in primary key column(s)');
    }
  }
}

/**
 * The filters of a PUT's `WHERE` (`QueryBuilder.hs:139` `putConditions`), a
 * flat `AND` of the root's own conditions. A filter tree (`and=(…)`, `or=(…)`)
 * is a single condition of the root that no `Filter` carries, so PostgREST
 * cannot read it as a key equality and refuses it.
 */
function topLevelConditions(node: FilterNode | null): ConditionNode[] {
  if (!node) return [];
  if (node.kind === 'condition') return [node];
  if (node.kind === 'logic' && node.operator === 'and' && !node.negated) return node.children.flatMap(topLevelConditions);
  return [];
}

function replaceError(status: number, code: string, message: string): AnygrestError {
  return new AnygrestError(status, code, message);
}

/** `true` for a select that asks for the whole row (no column list). */
export function selectsWholeRow(select: SelectNode[] | undefined): boolean {
  return !select || select.length === 0 || select.some((node) => node.kind === 'column' && node.column === '*');
}
