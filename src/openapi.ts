/**
 * The OpenAPI 2.0 document `GET /` serves: a port of
 * `src/library/PostgREST/Response/OpenAPI.hs`. It is Swagger 2.0 — `swagger`,
 * `definitions`, `parameters`, `securityDefinitions` — because that is what the
 * upstream suite validates against `test/spec/fixtures/openapi.json`.
 *
 * Two things need the database: the schema's, relations' and columns' comments
 * (`obj_description` / `col_description`) and, under `openapi-mode:
 * follow-privileges`, the tables and routines the request's role may reach.
 * {@link loadOpenApiMeta} reads them once per server; the document itself is
 * built from the schema cache plus that metadata.
 */
import { isKnownDialect, specFor } from './dialects/registry.js';
import type { Knex } from 'knex';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AnygrestOptions } from './app.js';
import type { Dialect } from './db/knex.js';
import {
  SchemaCache,
  schemaCacheChecksum,
  serializeSchemaCache,
  type ColumnMeta,
  type FunctionMeta,
  type TableMeta,
} from './db/schema.js';
import { AnygrestError } from './errors.js';

/** `Config.hs:158-165` `OpenAPIMode`. */
export type OpenApiMode = 'follow-privileges' | 'ignore-privileges' | 'disabled';

/** `MediaType.toContentType MTOpenAPI` (`Response.hs:217`). */
export const OPENAPI_CONTENT_TYPE = 'application/openapi+json; charset=utf-8';

/**
 * Default entries of the per-role OpenAPI document cache (anygrest extension).
 * Each entry is one serialized document keyed by the schema cache it was built
 * from and the role it was filtered for, so a cache full of roles falls back
 * to rebuilding rather than growing without bound.
 */
export const DEFAULT_OPENAPI_CACHE_MAX_ENTRIES = 32;

/**
 * A bounded cache of generated OpenAPI documents. The key names the schema
 * cache (and the role the document was filtered for), the value is the
 * serialized document — the same JSON `GET /` sends — so a hit costs a
 * `JSON.parse` and no database query. The oldest entry is evicted when the
 * cache is full; an `undefined` max (or one below 1) turns the cache off.
 */
export class OpenApiCache {
  private readonly entries = new Map<string, string>();
  private readonly maxEntries: number | undefined;

  constructor(maxEntries: number | undefined) {
    this.maxEntries = maxEntries;
  }

  get enabled(): boolean {
    return this.maxEntries !== undefined && this.maxEntries >= 1;
  }

  get size(): number {
    return this.entries.size;
  }

  get(key: string): Record<string, unknown> | undefined {
    if (!this.enabled) return undefined;
    const serialized = this.entries.get(key);
    if (serialized === undefined) return undefined;
    // Refresh recency (a Map iterates in insertion order).
    this.entries.delete(key);
    this.entries.set(key, serialized);
    return JSON.parse(serialized) as Record<string, unknown>;
  }

  set(key: string, document: Record<string, unknown>): void {
    if (!this.enabled) return;
    const serialized = JSON.stringify(document);
    this.entries.delete(key);
    while (this.entries.size >= this.maxEntries!) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
    this.entries.set(key, serialized);
  }

  clear(): void {
    this.entries.clear();
  }
}

/**
 * The cache key of a generated document: the schema cache it was built from
 * (its content digest, so `reload()` — which installs a fresh cache — never
 * reads a stale document) and the role its privileges were checked for (a
 * `follow-privileges` document lists only what that role may reach, so it
 * cannot be shared across roles). The `tables` allowlist and the document
 * options are fixed for the life of the instance and need no key.
 */
export function openApiCacheKey(
  cache: SchemaCache,
  role: string | null,
  mode: OpenApiMode,
): string {
  // The cache's own Maps do not survive JSON.stringify (they serialize as
  // `{}`), so the digest is taken over its serialized snapshot.
  const content = schemaCacheChecksum(serializeSchemaCache(cache));
  return JSON.stringify([mode, cache.schema, content, role]);
}

/** `Error.hs:125,172,199` `OpenAPIDisabled`: the root is not served. */
export function openApiDisabled(): AnygrestError {
  return new AnygrestError(404, 'PGRST126', 'Root endpoint metadata is disabled');
}

/** A blank `db-root-spec` is unset, like every other config key. */
export function normalizedRootSpec(value: string | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

/**
 * `openapi-mode` normalised (`Config.hs:420-430`). An unrecognised value is the
 * default, `follow-privileges`.
 */
export function openApiModeOf(value: string | undefined): OpenApiMode {
  switch (value?.trim().toLowerCase()) {
    case 'ignore-privileges':
    case 'ignorepriv':
      return 'ignore-privileges';
    case 'disabled':
      return 'disabled';
    default:
      return 'follow-privileges';
  }
}

/**
 * What `GET /` names, after `getResource` (`ApiRequest.hs:178-186`): the
 * document, a routine (`db-root-spec`) or the disabled root.
 */
export interface OpenApiRoute {
  mode: OpenApiMode;
  rootSpec: string | null;
}

export function openApiRoute(options: AnygrestOptions, rootSpec: string | null): OpenApiRoute {
  return { mode: openApiModeOf(options.openApiMode), rootSpec };
}

/**
 * The `package.json` version the document reports: `prettyVersion`
 * (`Version.hs`) is its first two components, `docsVersion` its first. A
 * one-component version is a pre-release (`17` is `17 (pre-release)`), whose
 * docs live under `latest`.
 */
function packageVersion(): { pretty: string; docs: string } {
  let version = '17';
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    const pkg = JSON.parse(readFileSync(join(here, '..', 'package.json'), 'utf8')) as { version?: string };
    version = String(pkg.version ?? version);
  } catch {
    // A build without `package.json` still answers with a document.
  }
  return versionParts(version);
}

/** `Version.hs`: the document's version pair from a release string. */
export function versionParts(version: string): { pretty: string; docs: string } {
  const parts = version.split('.');
  if (parts.length === 1) return { pretty: `${parts[0]} (pre-release)`, docs: 'latest' };
  return { pretty: parts.slice(0, 2).join('.'), docs: `v${parts[0]}` };
}

/**
 * What the document needs beyond the schema cache, read once per server: the
 * schema's comment, the relations' and columns' comments and routines'
 * comments. `null` says the engine's catalogs do not carry them, and the
 * document is then built from the schema cache alone.
 */
export interface OpenApiMeta {
  /** The `COMMENT ON SCHEMA`: the API title and description (`postgrestSpec`). */
  schemaDescription: string | null;
  /** Relation name -> its `COMMENT ON TABLE`/`VIEW`. */
  tableComments: Map<string, string>;
  /** `table.column` -> its `COMMENT ON COLUMN`. */
  columnComments: Map<string, string>;
  /** Routine name -> its `COMMENT ON FUNCTION`. */
  functionComments: Map<string, string>;
}

/** `Catalog/Query.hs` `schemaDescription`: the served schema's comment. */
const SCHEMA_DESCRIPTION_SQL = `
  SELECT obj_description(n.oid, 'pg_namespace') AS "description"
  FROM pg_namespace n
  WHERE n.nspname = ?
`;

const RELATION_COMMENTS_SQL = `
  SELECT c.relname AS "name", obj_description(c.oid, 'pg_class') AS "comment"
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = ? AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
    AND obj_description(c.oid, 'pg_class') IS NOT NULL
`;

const COLUMN_COMMENTS_SQL = `
  SELECT c.relname AS "table", a.attname AS "name", col_description(a.attrelid, a.attnum) AS "comment"
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
  WHERE n.nspname = ? AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
    AND col_description(a.attrelid, a.attnum) IS NOT NULL
`;

const FUNCTION_COMMENTS_SQL = `
  SELECT p.proname AS "name", obj_description(p.oid, 'pg_proc') AS "comment"
  FROM pg_proc p
  JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = ? AND obj_description(p.oid, 'pg_proc') IS NOT NULL
`;

interface Row {
  [key: string]: unknown;
}

async function rows(knex: Knex, sql: string, schema: string): Promise<Row[]> {
  const result = (await knex.raw(sql, [schema])) as { rows?: Row[] } | Row[];
  return Array.isArray(result) ? result : (result.rows ?? []);
}

/** Reads the comments of the served schema; `null` on an engine without them. */
export async function loadOpenApiMeta(
  database: { knex: Knex; dialectName?: string; dialect?: Dialect },
  schema: SchemaCache,
): Promise<OpenApiMeta | null> {
  if (specFor(String(database.dialectName ?? schema.dialectName ?? '')).family !== 'postgres') return null;
  try {
    const [schemaRows, relationRows, columnRows, functionRows] = await Promise.all([
      rows(database.knex, SCHEMA_DESCRIPTION_SQL, schema.schema),
      rows(database.knex, RELATION_COMMENTS_SQL, schema.schema),
      rows(database.knex, COLUMN_COMMENTS_SQL, schema.schema),
      rows(database.knex, FUNCTION_COMMENTS_SQL, schema.schema),
    ]);
    return {
      schemaDescription: schemaRows[0]?.description == null ? null : String(schemaRows[0]!.description),
      tableComments: new Map(relationRows.map((row) => [String(row.name), String(row.comment ?? '')])),
      columnComments: new Map(
        columnRows.map((row) => [`${String(row.table)}.${String(row.name)}`, String(row.comment ?? '')]),
      ),
      functionComments: new Map(functionRows.map((row) => [String(row.name), String(row.comment ?? '')])),
    };
  } catch {
    // An engine whose catalogs lack these functions still serves a document.
    return null;
  }
}

/**
 * The document's comments as the fixtures store them. The suite's SQL was
 * written on a CRLF checkout, so `COMMENT ON` kept `\r` in the text
 * (`grandchild_entities description\r\nthat spans`); PostgREST's LF checkout
 * never had them. Normalising to `\n` keeps the expectations, which spell
 * `\n`, engine-independent.
 */
function normalizedComment(comment: string | undefined): string | undefined {
  return comment?.replace(/\r\n?/g, '\n');
}

/** `toSwaggerType` (`Response/OpenAPI.hs`): the column's nominal type. */
type SwaggerType = 'string' | 'boolean' | 'integer' | 'number' | 'array';

function toSwaggerType(colType: string): SwaggerType | null {
  switch (colType) {
    case 'character varying':
    case 'character':
    case 'text':
      return 'string';
    case 'boolean':
      return 'boolean';
    case 'smallint':
    case 'integer':
    case 'bigint':
      return 'integer';
    case 'numeric':
    case 'real':
    case 'double precision':
      return 'number';
    case 'json':
    case 'jsonb':
      return null;
    default:
      // `T.takeEnd 2 colType`: `<type>[]` is the array type of `<type>`.
      return colType.endsWith('[]') ? 'array' : 'string';
  }
}

function toSwaggerFormat(colType: string): string {
  switch (colType) {
    case 'smallint':
    case 'integer':
      return 'int32';
    case 'bigint':
      return 'int64';
  }
  // A modifier (`character(1)`, `character varying(64)`) is not part of the
  // format (`toSwaggerFormat` passes the *type*, and `format_type(…, NULL)` is
  // what `Catalog/Query.hs` names): the element of an array counts as a type
  // too, so `character(1)[]` is `character[]`.
  return colType
    .split('[]')
    .map((part) => part.replace(/^(character varying|character|numeric|bit varying)\(\d+\)$/, '$1'))
    .join('[]');
}

function typeFromArray(arrayType: string): string {
  return arrayType.endsWith('[]') ? arrayType.slice(0, -2) : arrayType;
}

/** `makePropertyItems`: `items` of an array column (or `{}` when untyped). */
function propertyItems(colType: string): Record<string, unknown> | undefined {
  if (toSwaggerType(colType) !== 'array') return undefined;
  const inner = toSwaggerType(typeFromArray(colType));
  return inner === null ? {} : { type: inner };
}

/**
 * `parseDefault`: a string default is wrapped in the quotes JSON needs. What
 * the catalogue reports is already a SQL literal — PostgreSQL writes the value
 * as `'value'::type` without regard to the checkout's line endings — and
 * PostgREST strips the surrounding quotes and re-adds them.
 */
function parseDefault(colType: string, colDefault: string): string {
  if (toSwaggerType(colType) === 'string' || colType.endsWith('[]')) {
    const suffix = `::${colType}`;
    const value = colDefault.endsWith(suffix) ? colDefault.slice(0, -suffix.length) : colDefault;
    return `"${value.replace(/^'+|'+$/g, '')}"`;
  }
  return colDefault;
}

/** `default_ .~ JSON.decode …`: the literal, or nothing when it is not JSON. */
function jsonLiteral(text: string): { ok: boolean; value?: unknown } {
  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch {
    return { ok: false };
  }
}

type SchemaObject = Record<string, unknown>;

/**
 * The foreign key note (`makeProperty`'s `fk`): the many-to-one / one-to-one
 * relation of this column whose source is a table rather than a view, listing
 * the *target table's* columns — a view's `projects.client_id` points at
 * `clients.id`, never at the view itself.
 */
function foreignKeyNote(schema: SchemaCache, table: TableMeta, column: ColumnMeta): string | undefined {
  const candidates = table.forward
    .filter((relation) => relation.sourceColumn === column.name)
    .map((relation) => ({ relation, target: schema.table(relation.targetTable) }))
    // `sortOn relFTableIsView`: a table relationship wins over a view's.
    .sort((a, b) => Number(a.target?.kind === 'view') - Number(b.target?.kind === 'view'));
  const single = candidates.find(({ relation }) => !relation.columns || relation.columns.length === 1);
  if (!single) return undefined;
  const target = single.relation.targetTable;
  const targetColumn = single.relation.targetColumn;
  return `This is a Foreign Key to \`${target}.${targetColumn}\`.<fk table='${target}' column='${targetColumn}'/>`;
}

/**
 * `makeProperty`'s `d`: the column's comment and a `Note:` block with the
 * primary-key and foreign-key markers, which replaces the comment when it has
 * only the block to say.
 */
function columnDescription(schema: SchemaCache, table: TableMeta, column: ColumnMeta, comment: string | undefined): string | undefined {
  const notes: string[] = ['Note:'];
  if (table.primaryKey.includes(column.name)) notes.push('This is a Primary Key.<pk/>');
  const fk = foreignKeyNote(schema, table, column);
  if (fk) notes.push(fk);
  if (notes.length === 1) return comment;
  return comment === undefined ? notes.join('\n') : `${comment}\n\n${notes.join('\n')}`;
}

/** `makeProperty`: type, items, format, `maxLength`, default, enum, description. */
function columnSchema(schema: SchemaCache, table: TableMeta, column: ColumnMeta, meta: OpenApiMeta | null): SchemaObject {
  const colType = column.dataType;
  // `toSwaggerFormat (colType col)`; `Catalog/Query.hs` reports the nominal type
  // without its modifiers, which `formatType` carries when the engine has it.
  const nominal = column.formatType ?? colType;
  const type = toSwaggerType(nominal);
  const out: SchemaObject = {};
  if (type !== null) out.type = type;
  if (type === 'array') {
    const items = propertyItems(nominal);
    if (items !== undefined) out.items = items;
  }
  out.format = toSwaggerFormat(nominal);
  // `maxLength` is `character(n)`'s declared length.
  const length = /^(?:character|char)\((\d+)\)$/.exec(colType);
  if (length) out.maxLength = Number(length[1]);
  if (column.defaultValue !== null && column.defaultValue !== undefined) {
    const parsed = jsonLiteral(parseDefault(nominal, String(column.defaultValue)));
    if (parsed.ok) out.default = parsed.value;
  }
  if (column.enumLabels && column.enumLabels.length > 0) out.enum = column.enumLabels;
  const comment = normalizedComment(meta?.columnComments.get(`${table.name}.${column.name}`));
  const description = columnDescription(schema, table, column, comment);
  if (description !== undefined) out.description = description;
  return out;
}
/** `makeTableDef`: one `definitions` entry. */
function tableDefinition(schema: SchemaCache, table: TableMeta, meta: OpenApiMeta | null): SchemaObject {
  const comment = normalizedComment(meta?.tableComments.get(table.name));
  const properties: Record<string, SchemaObject> = {};
  for (const column of table.columns) properties[column.name] = columnSchema(schema, table, column, meta);
  const required = table.columns.filter((column) => !column.nullable).map((column) => column.name);
  return {
    type: 'object',
    ...(comment === undefined ? {} : { description: comment }),
    properties,
    // A view has no not-null column; `mempty` leaves `required` out.
    ...(required.length > 0 ? { required } : {}),
  };
}

function ref(name: string): SchemaObject {
  return { $ref: `#/parameters/${name}` };
}

const PREFER_ENUM: Record<string, string[]> = {
  count: ['count=none'],
  return: ['return=representation', 'return=minimal', 'return=none'],
  resolution: ['resolution=ignore-duplicates', 'resolution=merge-duplicates'],
};

/** `makePreferParam`. */
function preferParam(kinds: string[]): SchemaObject {
  const values = kinds.flatMap((kind) => PREFER_ENUM[kind] ?? []);
  return {
    name: 'Prefer',
    description: 'Preference',
    required: false,
    in: 'header',
    type: 'string',
    // `enum_ .~ if null enu then Nothing else …`: an empty list stays absent.
    ...(values.length > 0 ? { enum: values } : {}),
  };
}

/** `makeParamDefs`: the shared parameters, then one body and one row filter per table. */
function parameterDefs(tables: TableMeta[], meta: OpenApiMeta | null): Record<string, SchemaObject> {
  const defs: Record<string, SchemaObject> = {
    preferParams: preferParam(['params']),
    preferReturn: preferParam(['return']),
    preferCount: preferParam(['count']),
    preferPost: preferParam(['return', 'resolution']),
    select: { name: 'select', description: 'Filtering Columns', required: false, in: 'query', type: 'string' },
    on_conflict: { name: 'on_conflict', description: 'On Conflict', required: false, in: 'query', type: 'string' },
    order: { name: 'order', description: 'Ordering', required: false, in: 'query', type: 'string' },
    range: { name: 'Range', description: 'Limiting and Pagination', required: false, in: 'header', type: 'string' },
    rangeUnit: {
      name: 'Range-Unit',
      description: 'Limiting and Pagination',
      required: false,
      in: 'header',
      type: 'string',
      default: 'items',
    },
    offset: { name: 'offset', description: 'Limiting and Pagination', required: false, in: 'query', type: 'string' },
    limit: { name: 'limit', description: 'Limiting and Pagination', required: false, in: 'query', type: 'string' },
  };
  for (const table of tables) {
    defs[`body.${table.name}`] = {
      name: table.name,
      description: table.name,
      required: false,
      in: 'body',
      schema: { $ref: `#/definitions/${table.name}` },
    };
    for (const column of table.columns) {
      // `makeRowFilter` takes `colDescription` (the bare comment, no `Note:`).
      const comment = normalizedComment(meta?.columnComments.get(`${table.name}.${column.name}`));
      defs[`rowFilter.${table.name}.${column.name}`] = {
        name: column.name,
        required: false,
        in: 'query',
        type: 'string',
        ...(comment === undefined ? {} : { description: comment }),
      };
    }
  }
  return defs;
}

/** `makePathItem`: a table's methods follow its DML capabilities. */
function tablePathItem(table: TableMeta, comment: string | undefined): SchemaObject {
  const tn = table.name;
  const rowFilters = table.columns.map((column) => `rowFilter.${tn}.${column.name}`);
  const refs = (names: string[]): SchemaObject[] => names.map((name) => ref(name));
  const { summary, description } = summaryAndDescription(comment);
  const op = (rest: SchemaObject): SchemaObject => ({
    tags: [tn],
    summary,
    ...(description === undefined ? {} : { description }),
    ...rest,
  });
  const pathItem: SchemaObject = {
    get: op({
      parameters: refs([...rowFilters, 'select', 'order', 'range', 'rangeUnit', 'offset', 'limit', 'preferCount']),
      responses: {
        '206': { description: 'Partial Content' },
        '200': { description: 'OK', schema: { type: 'array', items: { $ref: `#/definitions/${tn}` } } },
      },
    }),
  };
  // `p (tableInsertable t || tableUpdatable t || tableDeletable t)`: a
  // materialised view, or one the engine calls read-only, has `GET` alone.
  const writable =
    table.readOnly !== true &&
    ((table.insertable ?? true) || (table.updatable ?? true) || (table.deletable ?? true));
  if (writable) {
    pathItem.post = op({
      parameters: refs([`body.${tn}`, 'select', 'preferPost']),
      responses: { '201': { description: 'Created' } },
    });
    pathItem.patch = op({
      parameters: refs([...rowFilters, `body.${tn}`, 'preferReturn']),
      responses: { '204': { description: 'No Content' } },
    });
    pathItem.delete = op({
      parameters: refs([...rowFilters, 'preferReturn']),
      responses: { '204': { description: 'No Content' } },
    });
  }
  return pathItem;
}

/**
 * `format_type(oid, NULL)` spells a type in the served schema unqualified,
 * because that schema is on `search_path`; the cache names it qualified
 * (`test.enum_menagerie_type`), so the qualifier is dropped to match.
 */
function routineTypeName(type: string, schemaName: string): string {
  const prefix = `${schemaName}.`;
  return type.startsWith(prefix) ? type.slice(prefix.length) : type;
}

/** `makeProcSchema`: the `args` body of `POST /rpc/<name>`. */
function routineBodySchema(routine: FunctionMeta, comment: string | undefined, schemaName: string): SchemaObject {
  const params = routine.arguments;
  // `requiredCount` is `pronargs - pronargdefaults` (`Plan.hs:316-325`
  // partitions `ppReq`); a variadic routine may omit its trailing values.
  const required = params
    .slice(0, routine.requiredCount)
    .filter((param) => param.name !== null)
    .map((param) => param.name as string);
  const properties: Record<string, SchemaObject> = {};
  for (const param of params) {
    if (param.name === null) continue;
    const out: SchemaObject = {};
    const typeName = routineTypeName(param.type, schemaName);
    // `makePropertyItems t` reads `t` itself, so a variadic parameter's `text[]`
    // becomes an array of `text[]` items; only a plain array column pairs with
    // `makePropertyItems`'s `typeFromArray`.
    const type = toSwaggerType(typeName);
    if (type !== null) out.type = type;
    if (type === 'array') {
      const items = routine.variadic ? { type: arrayItemType(typeName) } : propertyItems(typeName);
      if (items !== undefined) out.items = items;
    }
    out.format = toSwaggerFormat(typeName);
    properties[param.name] = out;
  }
  return {
    type: 'object',
    ...(required.length > 0 ? { required } : {}),
    ...(Object.keys(properties).length > 0 ? { properties } : {}),
    ...(comment === undefined ? {} : { description: comment }),
  };
}

/** `makePropertyItems t` on a variadic `t` sees an array, so the items are an array (`makeProcProperty`). */
function arrayItemType(arrayType: string): SwaggerType | null {
  return toSwaggerType(arrayType);
}

/** `makeProcGetParam`: one query parameter per argument (`makeProcGetParams`). */
function routineGetParams(routine: FunctionMeta, comment: string | undefined, schemaName: string): SchemaObject[] {
  const variadicParam = routine.variadic ? routine.arguments[routine.arguments.length - 1] : undefined;
  return routine.arguments
    .filter((param) => param.name !== null)
    .map((param, index) => {
      const required = index < routine.requiredCount;
      const typeName = routineTypeName(param.type, schemaName);
      if (variadicParam !== undefined && param === variadicParam) {
        // `schemaMulti`: `collectionFormat: multi` with the array's element and
        // the element's format (`toSwaggerFormat (typeFromArray t)`).
        return {
          name: param.name,
          required,
          collectionFormat: 'multi',
          in: 'query',
          items: {
            type: toSwaggerType(typeFromArray(typeName)) ?? 'string',
            format: toSwaggerFormat(typeFromArray(typeName)),
          },
          type: 'array',
        };
      }
      // `schemaNotMulti`: an array or untyped argument travels as a string.
      const type = toSwaggerType(typeName);
      const queryType = type === null || type === 'array' ? 'string' : type;
      return { name: param.name, required, in: 'query', type: queryType, format: toSwaggerFormat(typeName) };
    });
}

/** `makeProcPathItem`: a routine; `GET` only for a non-volatile one. */
function routinePathItem(routine: FunctionMeta, comment: string | undefined, schemaName: string): SchemaObject {
  const { summary, description } = summaryAndDescription(comment);
  const base = (): SchemaObject => ({
    tags: [`(rpc) ${routine.name}`],
    summary,
    ...(description === undefined ? {} : { description }),
    produces: ROUTINE_PRODUCES,
    responses: { '200': { description: 'OK' } },
  });
  const getOp: SchemaObject = { ...base(), parameters: routineGetParams(routine, comment, schemaName) };
  const postOp: SchemaObject = {
    ...base(),
    parameters: [
      { name: 'args', required: true, in: 'body', schema: routineBodySchema(routine, comment, schemaName) },
      ref('preferParams'),
    ],
  };
  return routine.volatile ? { post: postOp } : { get: getOp, post: postOp };
}

/** `makeMimeList [MTApplicationJSON, MTVndSingularJSON True, MTVndSingularJSON False]`. */
const ROUTINE_PRODUCES = ['application/json', 'application/vnd.pgrst.object+json', 'application/vnd.pgrst.object+json;nulls=stripped'];

/** `makeMimeList` of the document's `produces` / `consumes`. */
const DOCUMENT_MIME = [...ROUTINE_PRODUCES, 'text/csv'];

/** `makePathItem`'s `(tSum, tDesc)`: first line the summary, the rest the description. */
function summaryAndDescription(comment: string | undefined): { summary: string; description?: string } {
  if (comment === undefined) return { summary: '' };
  const index = comment.indexOf('\n');
  const summary = index === -1 ? comment : comment.slice(0, index);
  let rest = index === -1 ? '' : comment.slice(index + 1);
  // `T.dropWhile (== '\n')`: a blank line after the summary is dropped.
  rest = rest.replace(/^\n+/, '');
  return rest === '' ? { summary } : { summary, description: rest };
}

/** `pickProxy`: the proxy URI split like `Network.URI`'s authority. */
interface ProxyParts {
  scheme: string;
  host: string;
  port: number;
  path: string;
}

function pickProxy(uri: string | undefined): ProxyParts | null {
  if (!uri) return null;
  try {
    const url = new URL(uri);
    const scheme = url.protocol.replace(/:$/, '').toLowerCase();
    return {
      scheme,
      host: url.hostname,
      port: url.port === '' ? (scheme === 'http' ? 80 : 443) : Number(url.port),
      path: url.pathname === '' ? '/' : url.pathname,
    };
  } catch {
    // `isMalformedProxyUri`: PostgREST would have refused to start; here the
    // document falls back to this server's own address.
    return null;
  }
}

/**
 * This server's own address, the fallback `proxyUri` uses when no proxy is
 * configured (`configServerHost` / `configServerPort`). `serve` does not know
 * them without a request, so they come from the environment like the example's
 * `PORT`.
 */
function serverAddress(): { host: string; port: number } {
  return {
    host: process.env.ANYGREST_SERVER_HOST ?? 'localhost',
    port: Number(process.env.ANYGREST_SERVER_PORT ?? process.env.PORT ?? 3000),
  };
}

export interface OpenApiDocumentOptions {
  openApiServerProxyUri?: string;
  openApiSecurityActive?: boolean;
  openApiTitle?: string;
  openApiDescription?: string;
  openApiVersion?: string;
  /** `options.tables`: the relations the API exposes; never listed without. */
  tables?: AnygrestOptions['tables'];
}

/** Whether `options.tables` admits `table`; no allowlist means every relation. */
function allowsTable(options: OpenApiDocumentOptions, table: TableMeta): boolean {
  if (!options.tables) return true;
  return typeof options.tables === 'function'
    ? options.tables(table)
    : options.tables.includes(table.name);
}

/**
 * The whole document (`postgrestSpec`). The tables and routines are the schema
 * cache's; under `follow-privileges` the caller passes a cache already narrowed
 * to what the request's role reaches (`openapi-mode` in `MainTx.hs:286-300`).
 */
export function buildOpenApi(
  schema: SchemaCache,
  meta: OpenApiMeta | null,
  options: OpenApiDocumentOptions = {},
  address: { host: string; port: number } = serverAddress(),
): Record<string, unknown> {
  const routineList = [...schema.functions.values()].flat();
  const definitions: Record<string, SchemaObject> = {};
  // The `tables` allowlist is enforced here as well as on the schema cache:
  // the document is built from the cache passed in, which may not have had it
  // applied, and `ignore-privileges` must never list a table the API excludes.
  const tables = [...schema.tables.values()].filter((table) => allowsTable(options, table));
  for (const table of tables) definitions[table.name] = tableDefinition(schema, table, meta);
  const paths: Record<string, SchemaObject> = {
    '/': {
      get: {
        tags: ['Introspection'],
        summary: 'OpenAPI description (this document)',
        produces: [OPENAPI_CONTENT_TYPE.replace('; charset=utf-8', ''), 'application/json'],
        responses: { '200': { description: 'OK' } },
      },
    },
  };
  for (const table of tables) {
    paths[`/${table.name}`] = tablePathItem(table, normalizedComment(meta?.tableComments.get(table.name)));
  }
  for (const routine of routineList) {
    paths[`/rpc/${routine.name}`] = routinePathItem(routine, normalizedComment(meta?.functionComments.get(routine.name)), schema.schema);
  }

  const { title, description } = schemaInfo(schema, meta, options);
  const proxy = pickProxy(options.openApiServerProxyUri);
  const version = options.openApiVersion === undefined ? packageVersion() : versionParts(options.openApiVersion);
  const security = options.openApiSecurityActive === true;
  return {
    swagger: '2.0',
    info: {
      version: version.pretty,
      title,
      description,
    },
    externalDocs: {
      description: 'PostgREST Documentation',
      url: `https://postgrest.org/en/${version.docs === 'latest' ? 'latest' : `v${version.docs}`}/references/api.html`,
    },
    host: `${proxy?.host ?? address.host}:${proxy?.port ?? address.port}`,
    basePath: proxy?.path ?? '/',
    schemes: [(proxy?.scheme ?? 'http') === 'http' ? 'http' : 'https'],
    consumes: DOCUMENT_MIME,
    produces: DOCUMENT_MIME,
    paths,
    definitions,
    parameters: parameterDefs(tables, meta),
    ...(security
      ? {
          securityDefinitions: {
            JWT: {
              type: 'apiKey',
              name: 'Authorization',
              in: 'header',
              description: 'Add the token prepending "Bearer " (without quotes) to it',
            },
          },
          security: [{ JWT: [] }],
        }
      : {}),
  };
}

/**
 * `postgrestSpec`'s `(dTitle, dDesc)`: the schema's comment, its first line the
 * title. Without one the title is the PostgREST default.
 */
function schemaInfo(
  schema: SchemaCache,
  meta: OpenApiMeta | null,
  options: OpenApiDocumentOptions,
): { title: string; description: string } {
  void schema;
  const fallbackDescription = options.openApiDescription ?? 'This is a dynamic API generated by PostgREST';
  const comment = normalizedComment(meta?.schemaDescription ?? undefined);
  if (comment === undefined) {
    return { title: options.openApiTitle ?? 'PostgREST API', description: fallbackDescription };
  }
  const { summary, description } = summaryAndDescription(comment);
  return {
    title: summary === '' ? (options.openApiTitle ?? 'PostgREST API') : summary,
    description: description ?? fallbackDescription,
  };
}

// ---------------------------------------------------------------------------
// `openapi-mode` (`MainTx.hs:286-300` `openApiBody`)
// ---------------------------------------------------------------------------

/*
 * `CatalogQuery.accessibleTables` / `accessibleFuncs` (`Catalog/Query.hs`): the
 * names the *current* role may reach. PostgREST runs them inside the request's
 * transaction (`openApiBody`, `MainTx.hs:289-297`), so the document lists
 * exactly what that role could query. The table test is the query's own
 * `pg_has_role(relowner, 'USAGE') OR has_*_privilege(...)` disjunction — a
 * SELECT-rights check alone would hide `authors_only` from the owner.
 *
 * `relispartition` is `NULL` on CockroachDB rather than `false`, and a bare
 * `NOT c.relispartition` is `NULL` for it, which dropped every table and left
 * the document with nothing but `/` and the routines.
 */
const ACCESSIBLE_TABLES_SQL = `
  SELECT c.relname AS "name"
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE c.relkind IN ('v', 'r', 'm', 'f', 'p')
    AND c.relnamespace = quote_ident(?)::regnamespace
    AND (
      pg_has_role(c.relowner, 'USAGE')
      OR has_table_privilege(c.oid, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
      OR has_any_column_privilege(c.oid, 'SELECT, INSERT, UPDATE, REFERENCES')
    )
    AND NOT coalesce(c.relispartition, false)
  ORDER BY c.relname
`;

const ACCESSIBLE_FUNCTIONS_SQL = `
  SELECT DISTINCT p.proname AS "name"
  FROM pg_proc p
  WHERE p.pronamespace = quote_ident(?)::regnamespace
    AND (p.prokind <> 'f' OR has_function_privilege(p.oid, 'EXECUTE'))
`;

/** The transaction runner of `app.ts`, so the role queries run as the request's role. */
export type OpenApiTransaction = <T>(work: (handle: { knex: Knex }) => Promise<T>) => Promise<T>;

/** The bare engine name of a dialect (`'postgres'`, `'mysql'`, `'oracle'`, …). */
function dialectOf(cache: SchemaCache): string {
  const name = cache.dialectName ?? cache.dialect;
  return String(typeof name === 'string' ? name : ((name as { dialect?: string }).dialect ?? 'postgres')).toLowerCase();
}

/** Results of a raw query, across the drivers (pg/mssql `rows`, mysql2 `[rows]`, oracledb `rows`). */
async function rawRows(knex: Knex, sql: string, bindings: string[] = []): Promise<Row[]> {
  const result = (await knex.raw(sql, bindings)) as { rows?: Row[] } | [Row[], unknown] | Row[];
  if (Array.isArray(result)) {
    // mysql2 returns `[rows, fields]`; the other drivers a plain row array.
    return Array.isArray(result[0]) ? (result[0] as Row[]) : (result as Row[]);
  }
  return result.rows ?? [];
}

/**
 * A privilege filter's result: the names the request's role may reach. When
 * the engine cannot answer (no privilege catalogue, or the query fails), the
 * filter throws and the caller serves an empty document instead of the full
 * cache.
 */
interface AccessibleNames {
  tables: Set<string>;
  functions: Set<string>;
}

/** The relation names of a catalogue query; the driver may spell the alias `NAME`. */
function nameSet(rows: Row[], key = 'name'): Set<string> {
  return new Set(rows.map((row) => String(row[key] ?? row[key.toUpperCase()] ?? row[key.toLowerCase()] ?? '')));
}

/** PostgreSQL: the owner / privilege / EXECUTE checks PostgREST runs, as the request's role. */
async function postgresAccessible(knex: Knex, schema: string): Promise<AccessibleNames> {
  const [tableRows, functionRows] = await Promise.all([
    rows(knex, ACCESSIBLE_TABLES_SQL, schema),
    rows(knex, ACCESSIBLE_FUNCTIONS_SQL, schema),
  ]);
  return { tables: nameSet(tableRows), functions: nameSet(functionRows) };
}

/**
 * MySQL/MariaDB, MSSQL and Oracle read their own privilege catalogs, as the
 * request's role (the session has applied `SET ROLE` / `EXECUTE AS USER`):
 *
 * - MySQL/MariaDB: `information_schema` reports the *current* user's grants
 *   (`TABLE_PRIVILEGES`, `COLUMN_PRIVILEGES`). Neither engine has a
 *   `ROUTINE_PRIVILEGES` table, so routine EXECUTE is checked per routine
 *   with `information_schema.ROUTINES`: a routine is callable when the user
 *   holds the database-wide `EXECUTE` (or `ALL`) privilege, the login owns it
 *   (the definer), or — on MariaDB — the role's own grants apply. MySQL and
 *   MariaDB disagree on `ROUTINE_PRIVILEGES` and on role grants, so the two
 *   have their own branches.
 * - MSSQL: `information_schema` does not expose routine privileges at all
 *   (`ROUTINE_PRIVILEGES` does not exist); `sys.database_permissions` and
 *   `HAS_PERMS_BY_NAME` do, scoped to the `EXECUTE AS USER` identity.
 * - Oracle reads `USER_TAB_PRIVS` / `USER_COL_PRIVS` (grants to the user, its
 *   enabled roles, and `PUBLIC` through `SESSION_ROLES`). `USER_TAB_PRIVS`
 *   names the granted object `TABLE_NAME` (there is no `OBJECT_NAME`).
 *
 * SQLite has no roles or privileges at all, so there is nothing to filter (it
 * is handled in `visibleSchema`).
 */
async function otherAccessible(knex: Knex, dialect: string, schema: string): Promise<AccessibleNames> {
  switch (dialect) {
    case 'mysql':
    case 'mysql2':
    case 'mariadb': {
      // MySQL/MariaDB's `information_schema` privilege views only report the
      // *login's own* grants to a session (`TABLE_PRIVILEGES`,
      // `COLUMN_PRIVILEGES`, `USER_PRIVILEGES`), not the grants of the roles
      // `SET ROLE` enabled — and neither engine has a `ROUTINE_PRIVILEGES`
      // table. The role's grants come from a different catalog per engine:
      // MySQL 8 lists them in `ROLE_TABLE_GRANTS` / `ROLE_COLUMN_GRANTS` /
      // `ROLE_ROUTINE_GRANTS` (matched against `ENABLED_ROLES`); MariaDB has
      // no such tables and its `SHOW GRANTS` expands the enabled roles' grants
      // as `GRANT … ON db.tbl TO role` lines.
      const bare = (expr: string): string => `SUBSTRING_INDEX(REPLACE(REPLACE(REPLACE(${expr}, '''', ''), '"', ''), '\`', ''), '@', 1)`;
      const user = bare('CURRENT_USER()');
      if (specFor(dialect).name === 'mariadb') {
        // MariaDB: `SHOW GRANTS` lists the login's grants and, for every role
        // the session enabled, the role's grants (`GRANT … ON db.tbl TO
        // role`). Parse the lines whose grantee is the login or an enabled
        // role (`ENABLED_ROLES`).
        const [grantRows, enabledRows, userRows, dbRows] = await Promise.all([
          rawRows(knex, 'SHOW GRANTS'),
          rawRows(knex, 'SELECT ROLE_NAME AS name FROM information_schema.ENABLED_ROLES'),
          rawRows(knex, `SELECT ${user} AS name`),
          rawRows(knex, 'SELECT DATABASE() AS name'),
        ]);
        const enabled = nameSet(enabledRows);
        for (const row of userRows) enabled.add(String(row.name ?? row.NAME ?? ''));
        const database = String(dbRows[0]?.name ?? dbRows[0]?.NAME ?? '');
        const tables = new Set<string>();
        const functions = new Set<string>();
        const unquote = (name: string): string => name.replace(/`/g, '').replace(/^'|'$/g, '');
        for (const row of grantRows) {
          const line = String(Object.values(row)[0] ?? '');
          const grant = /^GRANT (.+) ON (.+?) TO (.+?)(?: IDENTIFIED BY .*)?$/i.exec(line);
          if (!grant) continue;
          const privs = grant[1] ?? '';
          const target = grant[2] ?? '';
          const grantee = grant[3] ?? '';
          if (!enabled.has(unquote(grantee).replace(/@.*$/, ''))) continue;
          const fn = /^FUNCTION (.+?)\.(.+)$/i.exec(target);
          if (fn) {
            if (unquote(fn[1] ?? '') === database && /EXECUTE|ALL/i.test(privs)) functions.add(unquote(fn[2] ?? ''));
            continue;
          }
          if (/^(PROCEDURE|TABLE) /i.test(target)) continue;
          const table = /^(.+?)\.(.+)$/.exec(target);
          if (!table) continue;
          const owner = unquote(table[1] ?? '');
          if (owner !== '*' && owner !== database) continue;
          const name = unquote(table[2] ?? '');
          if (name === '*') tables.add('*');
          else if (/SELECT|INSERT|UPDATE|DELETE|REFERENCES|ALL/i.test(privs)) tables.add(name);
        }
        const tableRows = tables.has('*')
          ? await rawRows(knex, 'SELECT TABLE_NAME AS name FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE()')
          : [...tables].map((name) => ({ name }));
        return { tables: nameSet(tableRows), functions };
      }
      // MySQL 8: direct grants from the privilege views, role grants from the
      // `ROLE_*` tables joined with `ENABLED_ROLES`.
      const [tableRows, functionRows] = await Promise.all([
        rawRows(knex, `
          SELECT DISTINCT TABLE_NAME AS name
          FROM information_schema.TABLE_PRIVILEGES
          WHERE TABLE_SCHEMA = DATABASE()
            AND ${bare('GRANTEE')} = ${user}
            AND PRIVILEGE_TYPE IN ('SELECT', 'INSERT', 'UPDATE', 'DELETE', 'REFERENCES')
          UNION
          SELECT DISTINCT TABLE_NAME
          FROM information_schema.COLUMN_PRIVILEGES
          WHERE TABLE_SCHEMA = DATABASE()
            AND ${bare('GRANTEE')} = ${user}
            AND PRIVILEGE_TYPE IN ('SELECT', 'INSERT', 'UPDATE', 'REFERENCES')
          UNION
          SELECT DISTINCT rt.TABLE_NAME
          FROM information_schema.ROLE_TABLE_GRANTS rt
          JOIN information_schema.ENABLED_ROLES er ON er.ROLE_NAME = ${bare('rt.GRANTEE')}
          WHERE rt.TABLE_SCHEMA = DATABASE()
            AND (FIND_IN_SET('SELECT', UPPER(rt.PRIVILEGE_TYPE)) OR FIND_IN_SET('INSERT', UPPER(rt.PRIVILEGE_TYPE))
              OR FIND_IN_SET('UPDATE', UPPER(rt.PRIVILEGE_TYPE)) OR FIND_IN_SET('DELETE', UPPER(rt.PRIVILEGE_TYPE))
              OR FIND_IN_SET('REFERENCES', UPPER(rt.PRIVILEGE_TYPE)) OR rt.PRIVILEGE_TYPE = 'ALL')
          UNION
          SELECT DISTINCT rc.TABLE_NAME
          FROM information_schema.ROLE_COLUMN_GRANTS rc
          JOIN information_schema.ENABLED_ROLES er ON er.ROLE_NAME = ${bare('rc.GRANTEE')}
          WHERE rc.TABLE_SCHEMA = DATABASE()
            AND (FIND_IN_SET('SELECT', UPPER(rc.PRIVILEGE_TYPE)) OR FIND_IN_SET('INSERT', UPPER(rc.PRIVILEGE_TYPE))
              OR FIND_IN_SET('UPDATE', UPPER(rc.PRIVILEGE_TYPE)) OR FIND_IN_SET('REFERENCES', UPPER(rc.PRIVILEGE_TYPE)))
        `),
        rawRows(knex, `
          SELECT DISTINCT r.ROUTINE_NAME AS name
          FROM information_schema.ROUTINES r
          WHERE r.ROUTINE_SCHEMA = DATABASE()
            AND r.ROUTINE_TYPE = 'FUNCTION'
            AND (r.DEFINER = CURRENT_USER()
              OR EXISTS (SELECT 1 FROM information_schema.USER_PRIVILEGES up
                         WHERE up.PRIVILEGE_TYPE IN ('EXECUTE', 'ALL PRIVILEGES')
                           AND ${bare('up.GRANTEE')} = ${user})
              OR EXISTS (SELECT 1 FROM information_schema.ROLE_ROUTINE_GRANTS rr
                         JOIN information_schema.ENABLED_ROLES er ON er.ROLE_NAME = ${bare('rr.GRANTEE')}
                         WHERE rr.ROUTINE_SCHEMA = DATABASE()
                           AND rr.ROUTINE_NAME = r.ROUTINE_NAME
                           AND rr.PRIVILEGE_TYPE = 'EXECUTE'))
        `),
      ]);
      return { tables: nameSet(tableRows), functions: nameSet(functionRows) };
    }
    case 'mssql': {
      // `EXECUTE AS USER` makes `CURRENT_USER` the request's user. Tables are
      // filtered by the `information_schema` privilege views, which are
      // scoped to `CURRENT_USER` (a fixed database role bypasses the
      // per-object rows: `db_owner`, the data reader/writer roles). SQL Server
      // has no `information_schema.ROUTINE_PRIVILEGES`, so routines use
      // `HAS_PERMS_BY_NAME` on the routines the catalogue lists for the
      // current user: a scalar function (`FN`) is callable with `EXECUTE`,
      // while a table-valued function (`IF`/`TF`) is queried with `SELECT`
      // (SQL Server refuses an object-level `GRANT EXECUTE` on them).
      // SQL Server has no schema namespace at the request level (`Accept-Profile`
      // answers to `public`); the exposed tables live in the login's default
      // schema, which `SCHEMA_NAME()` names (as the introspection queries use).
      const [tableRows, functionRows] = await Promise.all([
        rawRows(knex, `
          SELECT DISTINCT t.TABLE_NAME AS name
          FROM information_schema.TABLES t
          WHERE t.TABLE_SCHEMA = ISNULL(SCHEMA_NAME(), 'dbo')
            AND (IS_MEMBER('db_owner') = 1
              OR IS_ROLEMEMBER('db_datareader') = 1 OR IS_ROLEMEMBER('db_datawriter') = 1
              OR HAS_PERMS_BY_NAME(QUOTENAME(t.TABLE_SCHEMA) + '.' + QUOTENAME(t.TABLE_NAME), 'OBJECT', 'SELECT') = 1
              OR HAS_PERMS_BY_NAME(QUOTENAME(t.TABLE_SCHEMA) + '.' + QUOTENAME(t.TABLE_NAME), 'OBJECT', 'INSERT') = 1
              OR HAS_PERMS_BY_NAME(QUOTENAME(t.TABLE_SCHEMA) + '.' + QUOTENAME(t.TABLE_NAME), 'OBJECT', 'UPDATE') = 1
              OR HAS_PERMS_BY_NAME(QUOTENAME(t.TABLE_SCHEMA) + '.' + QUOTENAME(t.TABLE_NAME), 'OBJECT', 'DELETE') = 1)
        `),
        rawRows(knex, `
          SELECT DISTINCT r.ROUTINE_NAME AS name
          FROM information_schema.ROUTINES r
          WHERE r.ROUTINE_SCHEMA = ISNULL(SCHEMA_NAME(), 'dbo')
            AND (HAS_PERMS_BY_NAME(QUOTENAME(r.ROUTINE_SCHEMA) + '.' + QUOTENAME(r.ROUTINE_NAME), 'OBJECT', 'EXECUTE') = 1
              OR HAS_PERMS_BY_NAME(QUOTENAME(r.ROUTINE_SCHEMA) + '.' + QUOTENAME(r.ROUTINE_NAME), 'OBJECT', 'SELECT') = 1)
        `),
      ]);
      return { tables: nameSet(tableRows), functions: nameSet(functionRows) };
    }
    case 'oracle': {
      // `SESSION_ROLES` is the role set the request's session holds (`SET ROLE`
      // changed it); `USER` and `PUBLIC` are always grant recipients.
      const grantees = `(SELECT USER FROM dual UNION SELECT role FROM session_roles UNION SELECT 'PUBLIC' FROM dual)`;
      const [tableRows, functionRows] = await Promise.all([
        rawRows(knex, `
          SELECT DISTINCT TABLE_NAME AS name
          FROM user_tab_privs
          WHERE GRANTEE IN ${grantees}
            AND PRIVILEGE IN ('SELECT', 'INSERT', 'UPDATE', 'DELETE', 'READ', 'REFERENCES')
          UNION
          SELECT DISTINCT TABLE_NAME
          FROM user_col_privs
          WHERE GRANTEE IN ${grantees}
            AND PRIVILEGE IN ('SELECT', 'INSERT', 'UPDATE', 'REFERENCES')
        `),
        rawRows(knex, `
          SELECT DISTINCT TABLE_NAME AS name
          FROM user_tab_privs
          WHERE GRANTEE IN ${grantees} AND PRIVILEGE = 'EXECUTE'
        `),
      ]);
      return { tables: nameSet(tableRows), functions: nameSet(functionRows) };
    }
    default:
      throw new Error(`privilege filtering is not implemented for '${dialect}'`);
  }
}

/** A cache with no tables and no routines: the document the privileged path serves when it cannot verify. */
export function emptySchema(cache: SchemaCache): SchemaCache {
  return new SchemaCache(cache.db, cache.dialect, new Map(), new Map(), cache.schema, cache.representations, cache.dialectName);
}

/**
 * The schema cache the document is built from. `follow-privileges` narrows it
 * to what the request's role may reach: the privilege queries run inside the
 * request's transaction, as the request's role (`SET ROLE` / `EXECUTE AS USER`
 * are applied by the session there). PostgreSQL reads `pg_catalog`'s privilege
 * functions; MySQL/MariaDB, MSSQL and Oracle read their privilege catalogs;
 * SQLite has no roles and lists the exposed schema. A privilege read that
 * errors, or an engine that cannot filter, returns an **empty** schema — fail
 * closed — never the full cache. `ignore-privileges` keeps every relation of
 * the served schema. In both modes `options.tables` still hides the tables it
 * excludes.
 */
export async function visibleSchema(
  database: { knex: Knex },
  cache: SchemaCache,
  mode: OpenApiMode,
  inTransaction: OpenApiTransaction,
  options: { tables?: AnygrestOptions['tables']; debug?: boolean } = {},
): Promise<SchemaCache> {
  const dialect = dialectOf(cache);
  if (mode !== 'follow-privileges') return narrowed(cache, options);
  if (!isKnownDialect(dialect)) return emptySchema(cache);
  try {
    if (specFor(dialect).family === 'sqlite') {
      // SQLite has no `SET ROLE` and no privilege catalogue; every connection
      // has the same rights to the file.
      return narrowed(cache, options);
    }
    const names = await inTransaction(async ({ knex }) =>
      specFor(dialect).family === 'postgres'
        ? postgresAccessible(knex, cache.schema)
        : otherAccessible(knex, dialect, cache.schema),
    );
    return narrowed(cache, { ...options, only: names });
  } catch (error) {
    if (options.debug === true) {
      console.error(`anygrest: openapi: privilege filtering failed on '${dialect}' (${String(error)}); serving an empty document`);
    }
    return emptySchema(cache);
  }
}

/** The cache with the `tables` allowlist and, when given, the privileged names applied. */
function narrowed(
  cache: SchemaCache,
  options: { tables?: AnygrestOptions['tables']; only?: AccessibleNames },
): SchemaCache {
  if (options.tables === undefined && options.only === undefined) return cache;
  // The privilege catalogs spell names the way the engine stores them (MySQL
  // and MSSQL may return either case, Oracle upper-case); the cache folds the
  // names of case-insensitive engines to lower-case. PostgreSQL's keys are
  // exact, and so is its catalogue query's comparison.
  const privileged = (names: Set<string>, name: string): boolean => {
    if (names.has(name)) return true;
    return specFor(dialectOf(cache)).family !== 'postgres' && (names.has(name.toLowerCase()) || names.has(name.toUpperCase()));
  };
  const keptTables = new Map(
    [...cache.tables].filter(([, table]) => {
      // `allowsTable` queries the predicate by relation meta, as `app.ts` does.
      if (options.tables !== undefined && !allowsTable({ tables: options.tables }, table)) return false;
      return options.only === undefined || privileged(options.only.tables, table.name);
    }),
  );
  const keptFunctions = new Map(
    [...cache.functions].filter(([name]) => options.only === undefined || privileged(options.only.functions, name)),
  );
  return new SchemaCache(cache.db, cache.dialect, keptTables, keptFunctions, cache.schema, cache.representations, cache.dialectName);
}

// ---------------------------------------------------------------------------
// `db-root-spec` (`getResource []` is `ResourceRoutine qi`)
// ---------------------------------------------------------------------------

/** The call runner of `app.ts` (`callFunction`), bound to the request's transaction. */
export type OpenApiRoutineCaller = (
  handle: { knex: Knex; dialect: Dialect },
  cache: SchemaCache,
  name: string,
  query: URLSearchParams,
  body: unknown,
  method: string,
) => Promise<{ rows: Record<string, unknown>[]; scalar: boolean }>;

/**
 * Runs the `db-root-spec` routine and answers its single row, the way
 * `/rpc/<name>` renders it (`getAction` maps `GET`/`HEAD` of a routine to
 * `ActRoutine … InvRead`, `Response.hs` `CallReadPlan`). A routine no role may
 * call is answered `404 PGRST202`, and one PostgREST cannot plan — no routine
 * of that name in the schema `search_path` resolves — as well.
 */
export async function runRootSpec(
  name: string,
  routine: OpenApiRoutineCaller,
  inTransaction: <T>(work: (handle: { knex: Knex; dialect: Dialect }) => Promise<T>) => Promise<T>,
  cache: SchemaCache,
): Promise<unknown> {
  const candidates = cache.functionCandidates(name);
  if (candidates.length === 0) {
    throw new AnygrestError(
      404,
      'PGRST202',
      `Could not find the function public.${name} without parameters in the schema cache`,
    );
  }
  const result = await inTransaction((handle) => routine(handle, cache, name, new URLSearchParams(), null, 'GET'));
  return result.scalar ? (result.rows[0] ? Object.values(result.rows[0])[0] : null) : (result.rows[0] ?? null);
}

