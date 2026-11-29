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
import type { FilterNode, PreferOptions, QueryAST, SelectNode } from '../query/ast.js';
import type { TableMeta } from '../db/schema.js';

/** What `Prefer: return=` asked for. PostgREST's default is `minimal`. */
export type Representation = 'full' | 'headers-only' | 'minimal';

/**
 * The `Prefer` header beyond what `parsePrefer` keeps today. `parsePrefer`
 * (`src/query/parser.ts`) should record them; until it does, `writeResponse`
 * falls back to the parsed values (`missingAsked` to `missing !== 'default'`).
 */
export interface WritePreferences extends PreferOptions {
  /** `return=headers-only` was asked for. */
  returnHeadersOnly?: boolean;
  /** `missing=…` was asked for (any value). */
  missingAsked?: boolean;
  /** `handling=strict|lenient`, echoed as asked (`Preferences.hs:182-192`). */
  handling?: 'strict' | 'lenient' | null;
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
}

export interface WriteResponseInput {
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
  /** `true` with `sendBody`: the body is `application/json`. */
  sendContentType: boolean;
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
      status = input.outcome.created === false ? 200 : 201;
      break;
    case 'replace':
      status = body ? (input.outcome.created === true ? 201 : 200) : 204;
      break;
    default:
      status = body ? 200 : 204;
  }

  return {
    status,
    preferenceApplied: preferenceAppliedHeader(input),
    location: locationHeader(input),
    contentLocation: input.kind === 'replace' ? contentLocationHeader(input) : null,
    contentRange: contentRangeHeader(input),
    sendBody: body,
    sendContentType: body,
  };
}

/**
 * `Content-Range` (`RangeQuery.hs:contentRangeH`, `Preferences.hs:shouldCount`):
 * only for `count=exact|estimated`, never for `count=planned`.
 * - insert: the returned rows over the rows written (`Response.hs:108-110` is
 *   `contentRangeH 1 0`: an empty range, unless the body has rows) — `0-0/1`
 *   for one returned row, or a star over the count when none is;
 * - update / delete: the returned rows over the rows written;
 * - insert-or-replace: none (`Response.hs:148-164` sends no `Content-Range`).
 */
function contentRangeHeader(input: WriteResponseInput): string | null {
  const count = input.prefer.count;
  if (count === null || count === 'planned') return null;
  if (input.kind === 'replace') return null;
  const total = input.outcome.count;
  const returned = input.kind === 'insert' ? input.outcome.rows.length : Math.max(input.outcome.rows.length, total ?? 0);
  return `${returned > 0 ? `0-${returned - 1}` : '*'}/${total === null ? '*' : total}`;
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
  if (input.outcome.created === false) return null;
  if (input.outcome.rows.length !== 1) return null;
  return renderLocation(input.table, input.outcome.rows[0]!, input.dialect);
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
  const lower = new Map(Object.entries(row).map(([name, value]) => [name.toLowerCase(), value]));
  const parts: string[] = [];
  for (const key of keys) {
    const value = lower.get(key.toLowerCase());
    if (value === null || value === undefined) return null;
    parts.push(`${encodeURIComponent(key)}=${encodeURIComponent(`eq.${renderLocationValue(value, dialect)}`)}`);
  }
  return `/${encodeURIComponent(table.name)}?${parts.join('&')}`;
}

function renderLocationValue(value: unknown, dialect: string): string {
  if (typeof value === 'boolean') return dialect === 'mssql' ? String(Number(value)) : String(value);
  if (value instanceof Date) return value.toISOString();
  return String(value);
}

/**
 * `Preference-Applied` (`Preferences.hs:174-192`, restricted by
 * `responsePreferences`, `Response.hs:277-302`), in this order:
 * - `resolution=…` — inserts only, and only with a conflict target (a primary
 *   key or `on_conflict=`);
 * - `missing=…` — inserts and updates only, when it was asked for;
 * - `return=representation|headers-only` — a mutation, when it was asked for
 *   (never `return=minimal`, never the default, never `return=*`);
 * - `count=…` — when it was asked for;
 * - `handling=…` — as asked.
 */
function preferenceAppliedHeader(input: WriteResponseInput): string | null {
  const prefer = input.prefer;
  const parts: string[] = [];
  const resolutionApplies = input.kind === 'insert'
    && prefer.resolution !== null
    && (input.table.primaryKey.length > 0 || (input.onConflict?.length ?? 0) > 0);
  if (resolutionApplies) parts.push(`resolution=${prefer.resolution}`);
  const missingApplies = (input.kind === 'insert' || input.kind === 'update')
    && (prefer.missingAsked ?? prefer.missing !== 'default');
  if (missingApplies) parts.push(`missing=${prefer.missing}`);
  const representation = representationOf(prefer);
  if (input.kind !== 'replace' && representation !== 'minimal') {
    parts.push(`return=${representation === 'full' ? 'representation' : 'headers-only'}`);
  }
  if (prefer.count) parts.push(`count=${prefer.count}`);
  if (prefer.handling) parts.push(`handling=${prefer.handling}`);
  return parts.length > 0 ? parts.join(', ') : null;
}

/**
 * The insert-or-replace (`PUT`) checks PostgREST applies before writing
 * (`Plan.hs:1104-1133`): `limit` / `offset` are rejected (`PGRST114`), the
 * filters must be `eq` on all and only the primary key columns (`PGRST105`,
 * which a PK-less table fails too), and the payload must agree with them on
 * the key (`PGRST115`).
 */
export function assertReplaceRequest(table: TableMeta, query: QueryAST, rows: Record<string, unknown>[]): void {
  if (query.limit !== undefined || query.offset !== undefined) {
    throw replaceError(400, 'PGRST114', 'limit/offset querystring parameters are not allowed for PUT');
  }
  const keys = table.primaryKey;
  const filters = flatConditions(query.filters);
  const filtered = new Set(filters.map((node) => node.column.toLowerCase()));
  const expected = new Set(keys.map((key) => key.toLowerCase()));
  const same =
    keys.length > 0
    && filtered.size === expected.size
    && [...expected].every((key) => filtered.has(key))
    && filters.length === keys.length;
  if (!same) {
    throw replaceError(405, 'PGRST105', "Filters must include all and only primary key columns with 'eq' operators");
  }
  const [first = {}] = rows;
  const lower = new Map(Object.entries(first).map(([name, value]) => [name.toLowerCase(), value]));
  for (const key of keys) {
    const filter = filters.find((node) => node.column.toLowerCase() === key.toLowerCase())!;
    const value = lower.get(key.toLowerCase());
    if (value !== undefined && String(value) !== String(filter.value)) {
      throw replaceError(400, 'PGRST115', 'Payload values do not match URL in primary key column(s)');
    }
  }
}

/** The `eq` conditions of a filter tree, when it is a flat `and` of them. */
function flatConditions(node: FilterNode | null): Array<FilterNode & { kind: 'condition' }> {
  if (!node) return [];
  if (node.kind === 'condition') return node.operator === 'eq' ? [node] : [];
  if (node.kind === 'logic' && node.operator === 'and' && !node.negated) return node.children.flatMap(flatConditions);
  return [];
}

function replaceError(status: number, code: string, message: string): Error {
  const error = new Error(message) as Error & { status: number; code: string; details: null; hint: null };
  error.status = status;
  error.code = code;
  error.details = null;
  error.hint = null;
  return error;
}

/** `true` for a select that asks for the whole row (no column list). */
export function selectsWholeRow(select: SelectNode[] | undefined): boolean {
  return !select || select.length === 0 || select.some((node) => node.kind === 'column' && node.column === '*');
}
