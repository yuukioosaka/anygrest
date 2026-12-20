import type { Knex } from 'knex';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AnygrestError } from '../errors.js';
import type { Dialect, DialectInfo } from './knex.js';
import {
  ORACLE_OBJECT_COLUMNS_SQL,
  ORACLE_SCOPE,
  SQLITE_RELATIONS_SQL,
  readRelations,
  relationCapabilities,
  sqliteForeignKeyListSql,
  sqliteIndexInfoSql,
  sqliteIndexListSql,
  sqliteTableInfoSql,
  viewCatalog,
} from './introspect/views.js';
import { viewKeyDependencies, type ViewKeyConstraint } from './introspect/view-keys.js';

export interface ColumnMeta {
  name: string;
  /**
   * The column's type as `format_type` reports it — the domain name for a column
   * declared with one (`public.color`). PostgREST's `colNominalType`
   * (`Catalog/Table.hs`); a data representation is looked up by this name.
   */
  dataType: string;
  /**
   * The column's declared type without its modifiers, as PostgreSQL spells it
   * (`character`, `text[]`, `test.enum_menagerie_type`). It is the OpenAPI
   * document's `format` (`Response/OpenAPI.hs` `toSwaggerFormat`); only the
   * PostgreSQL family reports it.
   */
  formatType?: string;
  /** An enum's labels, in sort order (`Response/OpenAPI.hs` `makeProperty`'s `e`). */
  enumLabels?: string[];
  nullable: boolean;
  defaultValue: unknown;
  /** Generated / auto-increment columns must not be written on insert. */
  isGenerated: boolean;
  isPrimaryKey: boolean;
  isUnique: boolean;
  /** Referenced single-column foreign key, if any. */
  foreignKey: { table: string; column: string } | null;
  /**
   * Base type of a column declared with a domain (recursively), e.g. `tsvector`
   * for `test.tsvector_not_empty`; unset for a column of a plain type. It is
   * PostgREST's `colType` (`Catalog/Table.hs:50`), resolved by `baseTypesCte`
   * (`Catalog/Query.hs:18`).
   */
  baseType?: string;
}

export interface RelationMeta {
  /** Constraint name as reported by the database. */
  name: string;
  /**
   * Which row of the relationship this is. `SchemaCache.hs:143` applies
   * `addInverseRels` last: every many-to-one (`M2O`) row yields a separate,
   * column-swapped one-to-many (`O2M`) row, so a self reference is two rows
   * holding the same key in opposite directions (`Relationship.hs`
   * `relIsSelf`). `forward` is the row as listed on the table that owns the
   * key, `inverse` the row derived from it on the other table.
   */
  role?: 'forward' | 'inverse';
  sourceTable: string;
  sourceColumn: string;
  targetTable: string;
  targetColumn: string;
  /** `one` when the fk column is unique, `many` otherwise. */
  cardinality: 'one' | 'many';
  /**
   * Set on the synthetic relation of a computed (`setof`) function
   * (`Relationship` `ComputedRel`): the function returns a single row, so the
   * relation is to-one whatever `cardinality` says (it is always `many` there).
   */
  single?: boolean;
  /**
   * Every column pair of a composite foreign key, in key order. A composite
   * constraint is one relation with several pairs, not one relation per
   * column (`Relationship` of `SchemaCache.hs` carries `[(Column,
   * Column)]`); `sourceColumn`/`targetColumn` are the first pair.
   */
  columns?: Array<{ column: string; foreignColumn: string }>;
  /**
   * Set on a many-to-many relation: the junction table that joins the two
   * tables (`SchemaCache.hs` `addM2MRels`, `Relationship` `Junction`).
   */
  junction?: JunctionMeta;
  /**
   * The constraint's position in the introspected list (`pg_constraint.conrelid,
   * conname`, `SchemaCache.hs:706-741`), so ambiguous embeds list candidates in
   * the order PostgREST does.
   */
  sortOrder?: number;
  /**
   * Derived through a view (`SchemaCache.hs` `addViewM2OAndO2ORels`): the
   * source side of the relation is a view, not the table that owns the key.
   */
  tableIsView?: boolean;
  /** The same for the target side: the relation points at a view. */
  foreignTableIsView?: boolean;
}

/** Which key a view dependency names (`SchemaCache.hs` `KeyDep`). */
export type ViewKeyDep = 'p' | 'f' | 'f_ref';

/**
 * A view column that selects a key column of a base table
 * (`ViewKeyDependency` of `SchemaCache.hs`, `allViewsKeyDependencies`).
 */
export interface ViewKeyDependency {
  /** The schema of the key's base table; a view may read one that is not exposed. */
  baseSchema: string;
  baseTable: string;
  viewTable: string;
  /** The constraint of the base table (`conname`). */
  constraint: string;
  /** `p` for a primary key, `f` for a foreign key's own columns, `f_ref` for the columns it references. */
  type: ViewKeyDep;
  /** The key columns in key order, each with every view column that selects it. */
  columns: Array<{ column: string; viewColumns: string[] }>;
}

/** A junction table joining two tables through two of its foreign keys. */
export interface JunctionMeta {
  table: string;
  /** Foreign key constraint on the junction side of the source table. */
  sourceName: string;
  /** Foreign key constraint on the junction side of the target table. */
  targetName: string;
  /** Junction column -> source column, in key order. */
  sourceColumns: Array<{ column: string; foreignColumn: string }>;
  /** Junction column -> target column, in key order. */
  targetColumns: Array<{ column: string; foreignColumn: string }>;
  /**
   * Every column pair of the relation, source side first: the join condition of
   * the embed (`Plan.hs` `getJoinConditions`) covers the pair's two foreign keys,
   * and each direction joins on the side its parent table stands on.
   */
  sourcePairs: Array<{ column: string; foreignColumn: string }>;
  /** The same list, target side first. */
  targetPairs: Array<{ column: string; foreignColumn: string }>;
  /**
   * How many pairs `addM2MRels` derives over this junction: one per distinct
   * foreign key, so a two-key junction has one and a four-key one has four.
   */
  pairCount?: number;
}

/** Relation kinds PostgREST exposes (`pg_class.relkind` `r`/`p`/`v`/`m`/`f`). */
export type RelationKind = 'table' | 'view' | 'materialized view' | 'foreign table';

/** What the engine says about a relation, mirroring PostgREST's relation metadata. */
export interface TableCapabilities {
  /** Plain relation (table/partitioned table) or one of the view kinds. */
  kind?: RelationKind;
  /** No DML at all (materialised view, or a view the engine calls read-only). */
  readOnly?: boolean;
  /** `pg_relation_is_updatable` INSERT bit; unset for plain tables (always true). */
  insertable?: boolean;
  updatable?: boolean;
  deletable?: boolean;
  /**
   * A view the database rewrites itself, with no `INSTEAD OF` trigger
   * (`information_schema.views.is_trigger_updatable` is false). PostgREST
   * addresses such a view with `PUT` although it has no primary key — the key
   * columns come from the payload, since `tablePKCols` is empty for a view
   * (`OptionsSpec.hs:34-43`).
   */
  autoUpdatable?: boolean;
}

export interface TableMeta extends TableCapabilities {
  name: string;
  columns: ColumnMeta[];
  /** Empty for views: PostgREST never invents a primary key for one. */
  primaryKey: string[];
  /** Relations inferred from this table's outgoing foreign keys. */
  forward: RelationMeta[];
  /** Relations inferred from other tables' foreign keys pointing at this table. */
  reverse: RelationMeta[];
  /**
   * Functions of the exposed schema taking this table's row type and returning
   * a scalar, selected as `<function>(<table>)` and named after the function
   * (PostgREST's computed columns, `SchemaCache.hs:752-795`, `Query.hs:...`).
   */
  computedColumns?: ComputedColumnMeta[];
}

/**
 * A function serving as a computed column of a relation (PostgREST reads them
 * from `pg_proc`; `SchemaCache.hs:752-795` with `p.proargtypes[0]` the row type
 * and `p.prorettype` a relation type is the *computed relationship* query, while
 * the computed-column query is `Query.hs:130-175` / `Routines.hs`).
 */
export interface ComputedColumnMeta {
  /** The column name: the function name, lower-case like every REST name. */
  name: string;
  /** The function name as the engine spells it (the name in the SQL call). */
  functionName: string;
  /** `format_type` of the return type: the column's type in the response. */
  returnType: string;
  /** The scalar type of the result used to format it (`boolean`, `int8`, …). */
  dataType: string;
}

export interface RelationReference {
  meta: RelationMeta;
  /** `true` when the parent table holds the foreign key (many-to-one embed). */
  forward: boolean;
  /**
   * The relation is a computed one: `meta` describes the function, not a
   * foreign key (`ComputedRelationship` of `SchemaCache.hs:791`, which
   * `Plan.hs:679` matches by the function's name).
   */
  computed?: ComputedRelationMeta;
}

/**
 * A function serving as a computed relationship (`SchemaCache.hs:760-793`
 * `computedRels`): one argument of a relation's row type and a relation's row
 * type as result. `SETOF` / `ROWS 1` would give a one-to-many, anything else is
 * read as a single row (`single_row` in that query).
 */
export interface ComputedRelationMeta {
  /** The schema-qualified function, as the SQL call names it (`test.fn`). */
  function: string;
  /** The schema the function lives in (`test`), which the call is qualified with. */
  functionSchema?: string;
  /** The relation whose row is the function's argument. */
  sourceTable: string;
  /** The schema of `sourceTable`. */
  sourceSchema?: string;
  /** The relation of the result rows (the embed's target). */
  targetTable: string;
  /** The schema of `targetTable`. */
  targetSchema?: string;
  /** The result is read as one row (`ROWS 1` / a non-`SETOF` scalar type). */
  single: boolean;
  /** The function's name is shared by another function of its schema, so the overload has to be picked by argument type. */
  overloaded?: boolean;
}

/** A stored function exposed at `/rpc/:name` (PostgREST `pg_proc` entry). */
export interface FunctionMeta {
  name: string;
  /**
   * Every parameter of the routine in `proargnames` order, out-parameter names
   * included: a request binds only the `inParam` ones, and a call lists them
   * all so an omitted `DEFAULT` keeps its position.
   */
  arguments: Array<{ name: string | null; type: string; inParam?: boolean }>;
  /** Return type name with its modifiers (`SETOF` is stripped); `void` when none. */
  returnType: string;
  /** `true` for `RETURNS SETOF` / `RETURNS TABLE` / a set-returning type. */
  setReturning: boolean;
  /** The function returns a composite / row type (columns can be selected). */
  composite: boolean;
  /** `true` for `VOLATILE` functions, which must be called with `POST`. */
  volatile: boolean;
  /** `VARIADIC` argument: any number of trailing arguments may be supplied. */
  variadic: boolean;
  /** `proargdefaults` presence, i.e. the trailing arguments may be omitted. */
  hasDefaults: boolean;
  /**
   * `pronargs - pronargdefaults`: how many leading arguments must be given.
   * Every one of them is required, the rest have a default (`Plan.hs:316-325`
   * `matchesParams` partitions the parameters by `ppReq`).
   */
  requiredCount: number;
  /**
   * The columns of a `RETURNS TABLE(...)` function, read from
   * `proargmodes`/`proallargtypes`. Its row type is the anonymous
   * `pg_catalog.record`, so these are the only place its columns are known.
   */
  tableColumns?: Array<{ name: string; type: string }>;
  /**
   * The declared spelling of every parameter, in `proargnames` order (positional
   * parameters first, then OUT/INOUT ones). Only set when it differs from the
   * lower-case `arguments`, so a quoted parameter (`"fullName"`) is passed to the
   * routine as written (`QueryBuilder.hs:229` `pgFmtIdent (ppName a)`).
   */
  rawArgumentNames?: Array<string | null>;
  /**
   * The routine's own name as `pg_proc` spells it, when it differs from the
   * lower-case key the cache files it under: `test."quotedFunction"` is a
   * different routine from `test.quotedfunction`.
   */
  declaredName?: string;
  /** `RETURNS record`/`SETOF record` with no OUT parameters: the row shape is unknown up front. */
  returnsRecord?: boolean;
  /** The routine declares an OUT or INOUT parameter (`proargmodes` holds `o`/`b`). */
  outParam?: boolean;
  /**
   * The schema/owner holding the routine, when the engine's catalogue reports
   * one. The PostgreSQL family names the served schema explicitly instead (the
   * transaction's `search_path`); SQL Server, Oracle and MySQL/MariaDB qualify
   * the call with this name: SQL Server cannot call a bracketed but unqualified
   * routine, and the other two do not keep a per-request default schema.
   */
  schema?: string;
}

/**
 * Engines that match a relation name without regard to case. PostgreSQL (and
 * CockroachDB / Redshift) keep an unquoted identifier lower-case while a quoted
 * one keeps its spelling, so two relations can differ only in case and the
 * request has to name the one it means.
 */
const CASE_INSENSITIVE_RELATIONS: ReadonlySet<Dialect> = new Set<Dialect>(['oracle', 'mssql', 'mysql', 'mariadb', 'sqlite']);

/**
 * Whether the engine compares identifiers without regard to case. A column is
 * looked up the same way a relation is: Oracle reports an unquoted name in
 * upper case, so a request that spells `id` must still find `ID`.
 */
export function isCaseInsensitive(dialect: string): boolean {
  return CASE_INSENSITIVE_RELATIONS.has(dialect as Dialect);
}

export class SchemaCache {
  /** The schema this instance serves (`db-schemas`), e.g. `public`. */
  readonly schema: string;

  /** The relations of the served schema, keyed by `key()`. */
  readonly tables: Map<string, TableMeta>;

  constructor(
    /**
     * The connection the cache was read from. A cache restored from a saved
     * snapshot has none (`null`): it is already built and never introspects.
     */
    readonly db: Knex | null,
    readonly dialect: Dialect,
    /** The relations, keyed by any spelling; they are re-keyed with `key()`. */
    tables: ReadonlyMap<string, TableMeta>,
    readonly functions: Map<string, FunctionMeta[]> = new Map(),
    schema = DEFAULT_SCHEMA,
    /** PostgreSQL: the text parsers and JSON formatters of the domains in `columns`. */
    readonly representations: Map<string, DataRepresentation> = new Map(),
    /**
     * The engine name the cache was read from. `dialect` may be a richer
     * `DialectInfo` (CockroachDB and Redshift read PostgreSQL's catalogs), so
     * the plain name is kept beside it for per-engine decisions.
     */
    readonly dialectName: Dialect = typeof dialect === 'string'
      ? dialect
      : ((dialect as unknown as { dialect: Dialect }).dialect ?? 'postgres'),
    /**
     * The aggregates that render a relation or a scalar as a custom media type
     * (`dbMediaHandlers`, `SchemaCache.hs:996-1080`). Every engine starts from
     * `initialMediaHandlers`, so the builtin types resolve even where no
     * catalogue can add a custom one.
     */
    readonly mediaHandlers: readonly MediaHandlerMeta[] = INITIAL_MEDIA_HANDLERS,
    /** Domain type name -> the relation its base row type names (`returnTable`). */
    readonly returnedRelations: ReadonlyMap<string, string> = new Map(),
    /** The engine keeps identifier case (`lower_case_table_names = 0`). */
    readonly caseSensitiveNames = false,
  ) {
    this.schema = schema;
    // The map is keyed with `key()`; `name` is the spelling the request sees.
    this.tables = new Map();
    for (const [name, table] of tables) this.tables.set(this.key(name), table);
  }

  /**
   * Computed relationships per relation (`SchemaCache.hs:137-186`
   * `getOverrideRelationshipsMap`): indexed by the relation of the function's
   * argument, and addressed by the function's name (`relMapKey`). Kept as a
   * list of `[relation, function]` pairs rather than a map: `introspectSchema`
   * registers them on a cache it then discards, and a map built there would
   * not be the one the served cache reads.
   */
  private readonly computedEntries: Array<[string, ComputedRelationMeta]> = [];

  /** Registers a computed relationship (`computedRels` of `SchemaCache.hs`). */
  addComputedRelation(relation: ComputedRelationMeta): void {
    this.computedEntries.push([relation.sourceTable, relation]);
  }

  /** `true` when `name` is a foreign key of `table`, in either direction. */
  private hasPlainRelation(table: TableMeta, name: string): boolean {
    return [...table.forward, ...table.reverse].some(
      (relation) => relation.junction === undefined && (relation.targetTable === name || relation.sourceTable === name),
    );
  }

  /** The computed relationships of a relation, keyed by its name. */
  computedRelations(tableName: string): ComputedRelationMeta[] {
    return this.computedEntries.filter(([entryTable]) => entryTable === tableName).map(([, relation]) => relation);
  }

  /** Every computed relationship the cache holds, in registration order (for snapshots). */
  allComputedRelations(): ComputedRelationMeta[] {
    return this.computedEntries.map(([, relation]) => relation);
  }

  /**
   * The relations whose constraint is named `view`.
   *
   * Upstream keys its relationship map by the relation name, so a foreign key
   * named `clients` is reached by an embed of `clients` even when `clients` is
   * a table of its own: the embed reads the target the relation selects, not the
   * table its name spells (`Plan.hs:715-735` `view`).
   */
  private constraintInputs(view: string, alias: string): Set<string> {
    const inputs = new Set<string>();
    for (const table of this.tables.values()) {
      if (this.key(table.name) !== this.key(alias)) continue;
      for (const relation of [...table.forward, ...table.reverse]) {
        if (relation.name !== undefined && this.key(relation.name) === this.key(view)) inputs.add(this.key(table.name));
      }
    }
    return inputs;
  }

  /**
   * The key of a relation name in the cache.
   *
   * A request addresses a relation by exactly the name the engine reports
   * (`pg_class.relname`, `WITH UNIQUE "Escap3e;"`), so `"Escap3e; Workaround2"`
   * answers only to its own spelling and `test."Foo"` no longer collides with
   * `test.foo`. PostgREST keys its cache the same way (`SchemaCache.hs:101`:
   * `HashMap Schema (HashMap TableName …)`, a `TableName` being the `relname`).
   *
   * PostgreSQL keeps an unquoted identifier lower-case, so a request that
   * spells `Foo` for a table created as `foo` finds nothing. Engines that
   * compare identifiers without regard to case — Oracle reports every unquoted
   * name upper-case, SQL Server's collation, MySQL's `lower_case_table_names`
   * and SQLite's `LIKE` — keep the lower-case key they always had.
   */
  key(name: string): string {
    if (this.caseSensitiveNames) return name;
    return isCaseInsensitive(this.dialect) ? name.toLowerCase() : name;
  }

  /** The relation the request names (see `key()`). */
  table(name: string): TableMeta | undefined {
    return this.tables.get(this.key(name));
  }

  /**
   * The function that turns a column into its JSON form, or `null` when the
   * column's type has no `<type> -> json` representation.
   *
   * A plain type has none: `to_json(text)` is the engine's own conversion, not
   * a user formatter. A domain has one when it declares the cast — which is how
   * `label_color` is rendered `"#000100"` rather than `256`
   * (`Plan.hs` `withOutputFormat`, `SqlFragment.hs` `pgFmtTableCoerce`).
   */
  outputFormatter(column: Pick<ColumnMeta, 'dataType'>): string | null {
    return this.representation(column, 'json')?.castProcedure ?? null;
  }

  /**
   * The function that parses a text literal for the column, or `null` when the
   * column's type has no `text -> <type>` representation (the engine's input
   * function is then used, as for every plain type).
   *
   * `Plan.hs` `withTextParse`: a filter value on a domain column is parsed by
   * the domain's own function, so `select=id&label_color=eq.000100` and
   * `label_color=in.(000100,01E240)` work on the domain's text form.
   */
  textParser(column: Pick<ColumnMeta, 'dataType'>): string | null {
    return this.representation(column, 'text', true)?.castProcedure ?? null;
  }

  /**
   * The function that parses a JSON body value for the column, or `null` when
   * the column's type has no `json -> <type>` representation.
   *
   * `Plan.hs` `withJsonParse`: a written value reaches the engine as JSON and
   * is then parsed into the domain by its own function, so it accepts the form
   * the response shows.
   */
  jsonParser(column: Pick<ColumnMeta, 'dataType'>): string | null {
    return this.representation(column, 'json', true)?.castProcedure ?? null;
  }

  /**
   * The function that renders a column of a domain type as JSON, or `null` when
   * the type has no `json` form of its own.
   *
   * A `RETURNING` has to render it: the domain's output function writes the
   * base value (`2232576`), and only its declared cast writes the form the
   * response carries (`"#221100"`, `UpdateSpec.hs` "Data representations").
   */
  jsonRenderer(column: Pick<ColumnMeta, 'dataType'>): string | null {
    return this.representation(column, 'json')?.castProcedure ?? null;
  }

  private representation(
    column: Pick<ColumnMeta, 'dataType'>,
    targetType: 'json' | 'text',
    reverse = false,
  ): DataRepresentation | null {
    const type = column.dataType?.toLowerCase();
    if (!type || this.representations.size === 0) return null;
    // `"color json"` is `color -> json`; reversed asks for `json -> color`.
    return this.representations.get(`${reverse ? targetType : type} ${reverse ? type : targetType}`) ?? null;
  }

  /** Candidate functions for `/rpc/:name` (overloads share a name). */
  functionCandidates(name: string): FunctionMeta[] {
    return this.functions.get(name.toLowerCase()) ?? [];
  }

  /** The single function with the given name, or `undefined` when ambiguous. */
  function(name: string): FunctionMeta | undefined {
    const candidates = this.functionCandidates(name);
    return candidates.length === 1 ? candidates[0] : undefined;
  }

  /**
   * The name of a computed relation: the function's, as the request writes it.
   */
  private computedRelationName(relation: ComputedRelationMeta): string {
    return relation.function.slice(relation.function.lastIndexOf('.') + 1);
  }

  /**
   * PostgREST's `Supported relations` hint of a `PGRST200`: the relation names
   * the embed graph of `tableName` reaches, each qualified with the served
   * schema (`Response.hs` `relNames`, e.g. `test.users_tasks, test.comments`).
   * An empty list renders `none`.
   */
  supportedRelations(tableName: string): string {
    const table = this.tables.get(tableName);
    if (!table) return 'none';
    const names = [...table.forward, ...table.reverse].map((rel) =>
      rel.sourceTable === tableName ? rel.targetTable : rel.sourceTable,
    );
    const unique = [...new Set(names)];
    return unique.length === 0 ? 'none' : unique.map((name) => `${this.schema}.${name}`).join(', ');
  }

  /** Resolves a relation by its PostgREST alias, i.e. the target table (forward) or source table (reverse). */
  relation(tableName: string, alias: string): RelationMeta | undefined {
    return this.reference(tableName, alias)?.meta;
  }

  /**
   * Resolves an embed target together with its direction.
   *
   * PostgREST only accepts an unqualified embed when exactly one relation
   * exists in either direction; with several foreign keys between the tables
   * the request must say which one with a `!hint` (otherwise `PGRST201` with
   * status 300, which `hintedReference` reports as `PGRST200`).
   *
   * A foreign key constraint is one column list, whether the cache lists it
   * once per key column (a composite key used as a foreign key, `students_info
   * (id, code) → students(id, code)`) or once per direction (`capital →
   * country` and `country → capital`). Those rows are not competing
   * relationships, so an unqualified embed resolves to the first one instead of
   * `PGRST201` (`SchemaCache.hs` `addInverseRels`, `Plan.hs:645-730`
   * `findRel`: a relation is looked up by the target's name, never per column).
   */
  reference(
    tableName: string,
    alias: string,
    hints: readonly string[] = [],
    embed?: string,
    /** `!one` / `!many` override of the embedding cardinality. */
    cardinality?: 'one' | 'many',
  ): RelationReference | undefined {
    const table = this.tables.get(tableName);
    if (!table) return undefined;

    const override = (ref: RelationReference): RelationReference =>
      cardinality ? { ...ref, meta: { ...ref.meta, cardinality } } : ref;

    if (hints.length > 0) {
      // A written name that resolves to a relation of the parent honours its
      // hints (`sender:person_detail!message_sender_fkey`); one that is a
      // column of the parent (`country?select=name,id(name)`) names a key the
      // parent holds, so the hints select on the parent itself.
      const hinted = this.hintedReference(table, alias, hints, embed) ?? this.hintedReference(table, table.name, hints, embed);
      if (!hinted) return undefined;
      // The second lookup matches on the parent's own name (a key written as a
      // column); the written name is still the one that decides a self
      // reference's side, so it is applied here.
      return override({
        meta: hinted.meta,
        forward: isForwardReference(table, hinted.meta),
      });
    }

    // A computed relationship is registered under the function's name, which is
    // what the embed spells, and it overrides the detected relationships of the
    // same name (`getOverrideRelationshipsMap`: `HM.union computedRels`).
    // Resolved before the foreign-key lookup, so it wins over any relation
    // between the two tables that the name would otherwise select.
    const computed = this.computedRelations(table.name);
    if (hints.length === 0 || computed.length > 0) {
      const functionName = alias.includes('.') ? alias.slice(alias.lastIndexOf('.') + 1) : alias;
      // `relF` (`Plan.hs:702-712`): a computed relationship answers to the name
      // of the function *or* of its target relation, so `clients(name,
      // computed_projects(name))` inside `projects` reaches the function
      // `computed_projects` through the embed of `clients`, and a function named
      // after its own target (`designers`, `videogames`) overrides the foreign
      // key of that name.
      // The function's own name takes the embed. Its target's name only does
      // when the level has no foreign key of that name: `clients` inside
      // `projects` is the key to `clients`, not `computed_clients`, which
      // returns `clients` rows.
      const plainTarget = this.hasPlainRelation(table, functionName);
      const match = computed.filter((relation) => {
        if (relation.function === alias) return true;
        const own = relation.function.slice(relation.function.lastIndexOf('.') + 1);
        if (own === functionName) return true;
        return !plainTarget && relation.targetTable === functionName;
      });
      if (match.length > 0) {
        const target = match[0]!;
        return override({
          meta: {
            name: this.computedRelationName(target),
            sourceTable: table.name,
            sourceColumn: table.primaryKey[0] ?? table.columns[0]?.name ?? '',
            targetTable: target.targetTable,
            targetColumn: '',
            cardinality: target.single ? 'one' : 'many',
            single: target.single,
          },
          forward: false,
          computed: target,
        });
      }
    }

    // `Plan.hs:645-730` `findRel`: an unqualified embed takes every relation
    // where the written name is the far table (`target == qiName
    // relForeignTable`), is the foreign key constraint of a table (not a view)
    // or a single-column key of a table (not a view), in either direction, and
    // only the self relationship is special-cased (its one-to-many view by the
    // table name, its many-to-one by the key column).
    // Both lists hold the same relationship -- a forward and a reverse row, and
    // a many-to-many pair on each of its two tables -- but `findRel` filters the
    // one list of the origin table, so nothing is folded here.
    // A self reference has to be tested twice: as the many-to-one row it is
    // (`relTable`) and as the one-to-many row its inverse makes of the same
    // object, so it is not folded by identity.
    const matched = [...new Set([...table.forward, ...table.reverse])].filter((rel) => {
      if ((rel.role ?? 'forward') === 'inverse') {
        if (!isInverseRelation(table, rel)) return false;
      } else if (!isForwardRelation(table, rel)) return false;
      // A many-to-many pair is reached by the table it points at; its mirror is
      // the same pair read backwards, which no unhinted embed can name.
      if (rel.junction !== undefined) return matchesM2M(table, rel, alias);
      // `Plan.hs:675-694`: a self reference is two rows of the same key, and the
      // written name picks one -- the key column for the many-to-one row, the
      // table name for the one-to-many one. Both rows name the same table, so
      // the far-table test alone cannot separate them.
      if (rel.sourceTable === rel.targetTable) return matchesSelf(rel, table.name, alias);
      return matchesUnhinted(this, table, rel, alias);
    });
    if (matched.length === 0) return undefined;
    // A junction's two key directions derive the same pair, once per direction
    // (`addM2MRels`); an unqualified embed names one relationship, not two. A
    // self reference lists the same key in both `forward` and `reverse`, and
    // the forward row is the one that starts here, so it is kept.
    // `Plan.hs:700-712` `matchFKSingleCol target relCardinality`: when the name
    // the request wrote (`embed`) is the own column of a single-column key of
    // the parent, that key is the relationship it means -- `referee` and
    // `auditor` on `organizations` are two keys on the parent, not two
    // readings of the same one, and `user1`/`user2` on `user_friend` are told
    // apart the same way. A composite key never matches (`columns.length === 1`
    // is the upstream guard).
    const written = embed ?? alias;
    const distinct = (() => {
      const rows = [
        ...new Map(
          [...matched].reverse().map((rel) => [pairIdentity(rel), rel]),
        ).values(),
      ];
      if (rows.length < 2) return rows;
      const byOwnColumn = rows.filter((rel) => {
        const keyColumns = rel.columns ?? [{ column: rel.sourceColumn, foreignColumn: rel.targetColumn }];
        if (keyColumns.length !== 1) return false;
        // An inverse row has its endpoints swapped (`addInverseRels`), so the
        // column the key is on this table is the one it points at.
        const own = rel.role === 'inverse' ? keyColumns[0]!.foreignColumn : keyColumns[0]!.column;
        return own === written;
      });
      return byOwnColumn.length > 0 ? byOwnColumn : rows;
    })();
    if (distinct.length > 1) throw ambiguousRelationError(this, table, alias, distinct.sort(byConstraintOrder));
    const meta = distinct[0]!;
    // The one-to-many view of a self reference is the inverse row, not the
    // relation itself. The name that decides it is the one the request wrote
    // (`parent(*)` on `family_tree` is `embed`, `alias` is the table it names).
    // The direction is a property of the row (`addInverseRels`), so it is read
    // off it -- a self reference's two rows differ exactly by it, whichever of
    // them the written name selected.
    return override({ meta, forward: isForwardRelation(table, meta) });  }


  /**
   * The plain one-to-many/many-to-one relations of a table, ignoring the
   * many-to-many pairs. An explicit hint that names an edge of a junction table
   * still embeds the intermediate table, like PostgREST's `!<fk>` hints.
   */
  plainReference(
    tableName: string,
    alias: string,
    hints: readonly string[] = [],
    /** The name the request wrote, when it differs from the table it names. */
    embed?: string,
  ): RelationReference | undefined {
    const table = this.tables.get(tableName);
    if (!table) return undefined;
    // A computed relationship is not an edge of a junction table, so it is a
    // plain relation here too; leaving it out would report such an embed as
    // missing when its target is also a table (`videogames?select=designers(...)`
    // with a `designers(videogames)` function declares both).
    const matched = this.reference(tableName, alias, hints);
    if (matched?.computed) return matched;
    // The table the relation points at, which is what an unnamed embed writes;
    // `alias` is the name it renders under and may be a key's name instead.
    // `alias` is the name the embed renders under; when that name is a key of
    // the parent the written table is the parent itself, so a self reference is
    // read from the table's name and not from the key's.
    const relationTable = embed ?? alias;
    const matches = (rel: RelationMeta): boolean =>
      rel.junction === undefined &&
      // `Plan.hs:683-702`: the name the request wrote decides, not the one the
      // embed renders under (`relationTable`). A self reference's two rows name
      // the same table, so `matchesSelf` tells them apart by cardinality; a row
      // read from this table's side names its far end as `targetTable`
      // (`addInverseRels` swaps the endpoints).
      // A self reference names both rows the same table, so the only thing that
      // can tell them apart is the name the request wrote -- `alias` -- and not
      // the table it resolved to (`relationTable`, which is the parent itself
      // for `parent(*)`).
      (rel.sourceTable === rel.targetTable
        ? matchesSelf(rel, tableName, relationTable)
        : rel.targetTable === relationTable);
    const hint = hints.length > 0 ? hints[hints.length - 1] : undefined;
    const hintTable = hint !== undefined ? this.table(hint) : undefined;
    // A hint naming the intermediate table of a many-to-many pair replaces the
    // junction's own keys with the pair (`addM2MRels`), so they are no longer
    // candidates of their own (`sites!jobs(name)`).
    const namesJunction = [...table.forward, ...table.reverse].some(
      (rel) => rel.junction !== undefined && hintTable !== undefined && rel.junction.table === hintTable.name,
    );
    const eligible = (rel: RelationMeta): boolean => matches(rel) && !(namesJunction && isJunctionKey(hintTable, rel));
    // The name a key is selected by, as `Plan.hs:700-712` writes it: the far
    // table, the constraint, or a single key column.
    const names = (rel: RelationMeta): boolean => {
      if (hint === undefined || !eligible(rel)) return false;
      if (farTable(table, rel) !== alias) return false;
      return hintedRelationMatches(this, table, rel, alias, hint);
    };
    const relations = [...table.forward, ...table.reverse];
    // `Plan.hs:700-712` `matchFKSingleCol target relCardinality`: the name the
    // request wrote may be the own column of a single-column key of this table,
    // which is what tells two keys to the same table apart (`sender` and
    // `recipient` on `message`, `referee` and `auditor` on `organizations`).
    // It is `reference`'s tie-break without the throw: `plainReference` reports
    // no match instead of `PGRST201`, so the rule is applied here as a
    // preference and never as an ambiguity check.
    const namesOwnColumn = (rel: RelationMeta): boolean => {
      if (!eligible(rel)) return false;
      const keyColumns = rel.columns ?? [{ column: rel.sourceColumn, foreignColumn: rel.targetColumn }];
      if (keyColumns.length !== 1) return false;
      // An inverse row has its endpoints swapped (`addInverseRels`), so the
      // column the key is on this table is the one it points at.
      const own = rel.role === 'inverse' ? keyColumns[0]!.foreignColumn : keyColumns[0]!.column;
      return own === alias;
    };
    // Every hint has to select a relation on its own (`Plan.hs:713-730`), so an
    // unknown one leaves the embed unresolved instead of being ignored.
    for (const written of hints) {
      const reaches = relations.some(
        (rel) =>
          rel.junction === undefined
            ? rel.name === written ||
              farTable(table, rel) === written ||
              (rel.columns ?? [{ column: rel.sourceColumn, foreignColumn: rel.targetColumn }]).some(
                (pair) => pair.column === written || pair.foreignColumn === written,
              )
            : rel.junction.table === written,
      );
      if (!reaches) return undefined;
    }
    // The pair a junction hint names is what it selects; without one, the plain
    // key the embed names is the related row.
    const meta =
      relations.find(names) ??
      relations.find((rel) => rel.junction !== undefined && hintTable !== undefined && rel.junction.table === hintTable.name && farTable(table, rel) === alias) ??
      // `Plan.hs:700-712`: among the keys that reach the same table, the one the
      // request named by a single key column is the relationship it means. A row
      // a hint did not name must never win, so this only runs without a hint.
      (hint === undefined ? relations.find(namesOwnColumn) : undefined) ??
      // With a hint written, only a relation it names can be chosen: an unknown
      // hint leaves the embed unresolved rather than picking a key at random.
      (hint === undefined ? relations.find(eligible) : undefined);
    if (!meta) return undefined;
    // A self reference is the many-to-one view only when the written name is the
    // key it follows; an alias (`children:family_tree!parent`) asks for the
    // inverse, one-to-many view (`Plan.hs` `relIsToOne`).
    return {
      meta,
      forward: isForwardReference(table, meta),
    };
  }

  /**
   * Reference chosen by an explicit `!hint`.
   *
   * - a foreign key name selects the relation it defines (`posts!posts_user_id_fkey`);
   * - a column selects the relation using it: on the parent table a many-to-one
   *   embed (`posts!owner`), on the target table a one-to-many embed
   *   (`comments!post_id`).
   *
   * An ambiguous or unknown hint is `PGRST200`, like PostgREST.
   */
  private hintedReference(
    table: TableMeta,
    alias: string,
    hints: readonly string[],
    embed?: string,
  ): RelationReference | undefined {
    // `Plan.hs:713-730` `findRel`, the hinted case: every hint selects on its
    // own (two hints are ANDed), and the relation is chosen among the relations
    // whose far table is the written name. A hint may be a constraint, a key
    // column of either table, or the junction table of a many-to-many pair.
    const candidates: RelationMeta[] = [];
    for (const hint of hints) {
      const rels = [...table.forward, ...table.reverse].filter((rel) => hintedRelationMatches(this, table, rel, alias, hint));
      // `Plan.hs:713-730`: every hint selects on its own, so a hint that names no
      // relation rejects the embed even when the others match.
      if (rels.length === 0) return undefined;
      for (const rel of rels) candidates.push(rel);
    }
    // A hint that names a junction table picks the many-to-many pair -- or two
    // pairs, when the junction has more than two keys and both pair with the
    // hinted one (`!jobs(project:main_jobs(*))`). The junction's own keys are
    // what those pairs replaced (`addM2MRels`); one is still a candidate when
    // the hint also matches it and only one pair does (`sites!jobs(name)`,
    // matching `main_jobs` too).
    const pairs = candidates.filter((rel) => rel.junction !== undefined);
    if (pairs.length > 1) candidates.splice(0, candidates.length, ...pairs);
    // A pair is listed from both ends and, for a two-key junction, twice per
    // end; an embed carries one of each, so the fold is by pair and direction.
    const folded = candidates.filter(
      (candidate, index) =>
        candidates.findIndex(
          (other) =>
            pairIdentity(other) === pairIdentity(candidate) &&
            other.sourceTable === candidate.sourceTable &&
            other.targetTable === candidate.targetTable,
        ) === index,
    );
    candidates.splice(0, candidates.length, ...folded);
    // The pair is also listed from the far end; an embed of the pair starts at
    // this table, so those readings are not candidates (`relTable` is an
    // embed's origin). Only apply that when it leaves a single candidate.
    if (candidates.length > 1) {
      const own = candidates.filter((rel) => rel.sourceTable === table.name);
      if (own.length === 1) candidates.splice(0, candidates.length, own[0]!);
    }
    if (candidates.length === 0) {
      throw new AnygrestError(
        400,
        'PGRST200',
        `Could not find a relationship between '${table.name}' and '${alias}' in the schema cache`,
        null,
        `No relation between '${table.name}' and '${alias}' matches the hint '${hints.join('!')}'`,
      );
    }
    // The same relationship is listed in both directions, so it is folded to
    // one candidate; two pairs over one junction are two relationships of the
    // cache and stay two.
    const unique = candidates.filter(
      (candidate, index) =>
        candidates.findIndex(
          (other) =>
            other.name === candidate.name &&
            other.sourceTable === candidate.sourceTable &&
            other.targetTable === candidate.targetTable &&
            other.junction?.sourceColumns.map((pair) => pair.foreignColumn).join(',') ===
              candidate.junction?.sourceColumns.map((pair) => pair.foreignColumn).join(','),
        ) === index,
    );
    if (unique.length === 1) {
      const meta = unique[0]!;
      // A self reference started by a hint follows the foreign key the hint
      // names only when the written name is that key too: an alias
      // (`children:family_tree!parent`) asks for the inverse, one-to-many view.
      // `alias` is the table the embed names, `embed` the name it wrote.
      return { meta, forward: isForwardReference(table, meta) };
    }
    throw new AnygrestError(
      400,
      'PGRST200',
      `Could not find a relationship between '${table.name}' and '${alias}' in the schema cache`,
      null,
      `More than one relationship matches the hint '${hints.join('!')}' for '${embed ?? alias}'`,
    );
  }
}

/**
 * `Plan.hs:713-730`, the hinted case of `findRel`.
 *
 * The written name has to be the far table, and the hint names the foreign key
 * constraint, a single-column key of the source table (`client_id`) or of the
 * referenced one (`id`), or the junction table of a many-to-many pair. A table
 * hint also names the table a relation goes through (`files!touched_files`): an
 * intermediate table's key is replaced by the pair (`addM2MRels`), so the pair
 * is what the hint selects.
 */
function hintedRelationMatches(
  schema: SchemaCache,
  table: TableMeta,
  rel: RelationMeta,
  alias: string,
  hint: string,
): boolean {
  // Oracle spells unquoted columns (`ID`) and constraints upper-case while the
  // request writes them lower; names the engine matches without regard to case
  // compare through the cache's key.
  const sameName = (a: string, b: string): boolean => a === b || schema.key(a) === schema.key(b);
  const foreignTable = isInverseRelation(table, rel) ? rel.sourceTable : rel.targetTable;
  // `Plan.hs:713-720`: `target == qiName relForeignTable && (...)`, so the row
  // decides which end is foreign before the hint is read: one listed forward
  // reaches its target, the reverse reading of it reaches the table it came
  // from.
  if (foreignTable !== alias) return false;
  if (rel.junction !== undefined) {
    // `/sites?select=*,jobs!big_projects(*)`: an unqualified table hint may
    // also name the pair the same way an unqualified embed does.
    // `Plan.hs:667-669` `matchJunction` is the junction test and nothing else;
    // that the row reaches the written table is already settled above.
    return sameName(rel.junction.table, hint);
  }
  // `Plan.hs:709-720`: the written name is the foreign table, and the hint is
  // the constraint, a single-column key of either side, or -- for many-to-many
  // -- the junction (handled above).
  if (sameName(rel.name, hint)) {
    // A view over the far table carries the base key's constraint name
    // (`addViewM2OAndO2ORels`), so the constraint test names this relationship
    // only when the far end is the table the request wrote
    // (`not relFTableIsView`, `Plan.hs:704-708`); the projections of that key
    // are separate relationships (`clients!client` asks for `projects`, not for
    // `projects_view`). A request that writes the view itself keeps it
    // (`projects_view!project`, `person_detail!message_sender_fkey`).
    if (rel.foreignTableIsView === true && farTable(table, rel) !== alias) return false;
    return true;
  }
  // `Plan.hs:691-694`, the hinted case of a self reference:
  //
  //   target == qiName relForeignTable && isO2M relCardinality
  //     && matchFKRefSingleCol hnt relCardinality
  //
  // A self reference lists the same key twice with the endpoints swapped, so a
  // hint names both rows equally; only the one-to-many row `addInverseRels`
  // derives answers, and only through the column the key references there.
  if (rel.sourceTable === rel.targetTable) {
    const selfColumns = rel.columns ?? [{ column: rel.sourceColumn, foreignColumn: rel.targetColumn }];
    return rel.role === 'inverse' && selfColumns.length === 1 && sameName(selfColumns[0]!.foreignColumn, hint);
  }
  const columns = rel.columns ?? [{ column: rel.sourceColumn, foreignColumn: rel.targetColumn }];
  if (columns.length !== 1) return false;
  return sameName(columns[0]!.column, hint) || sameName(columns[0]!.foreignColumn, hint);
}

/**
 * `Plan.hs:645-730` `findRel`, the unhinted case: a relation is selected by the
 * name written in the select, which may be the far table, the foreign key
 * constraint or a single-column key of either table.
 *
 * Upstream looks the relation up in the `RelationshipsMap` of the origin table,
 * so every relation in either direction is a candidate, and names the same
 * table twice (`/first?select=second(*)` has two one-to-one keys, so the embed
 * is `PGRST201`) instead of picking one.
 */
function matchesUnhinted(schema: SchemaCache, table: TableMeta, rel: RelationMeta, alias: string): boolean {
  // `/family_tree?select=children:family_tree(*)`: the one-to-many view of a
  // self reference is selected by the table name; its many-to-one view by the
  // key column (`/family_tree?select=parent(*)`).
  if (rel.sourceTable === rel.targetTable) {
    // The forward row is the many-to-one view (`relTable` is the table); the
    // inverse row, which swaps the endpoints, is the one-to-many view.
    if ((rel.role ?? 'forward') === 'inverse') return alias === rel.targetTable;
    return alias === rel.name;
  }
  // `Plan.hs:700-712`, the unhinted case of `findRel`:
  //
  //   target == qiName relForeignTable
  //     || matchConstraint target relCardinality   && not relFTableIsView
  //     || matchFKSingleCol target relCardinality  && not relFTableIsView
  //
  // `target` is the written name and `relForeignTable` the far table of the
  // relation as listed on `table`: a row that runs from here names the table it
  // reaches, one that only points here names the table it starts from
  // (`/users?select=posts(*)`). Upstream filters the map of the embedding table
  // and never looks at which side the row is stored on, so the two key tests
  // are tried on every row that survives the far-table test -- a view over a
  // table resolves its own keys exactly as its base table does
  // (`/projects_view?select=client(*)`, `client` being the constraint name).
  const farName = rel.sourceTable === table.name ? rel.targetTable : rel.sourceTable;
  if (farName === alias) return true;
  if (rel.foreignTableIsView === true) return false;
  if (rel.name === alias) return true;
  // `relColumns` is `(col-from-relTable, col-from-relForeignTable)`, and
  // `addInverseRels` swaps it together with the endpoints, so an inverse row's
  // own column is still the one on `relTable` -- the *parent's* key. Naming a
  // row by its own column is how upstream spells the many-to-one view of a self
  // reference (`/family_tree?select=parent(*)`, see `matchesSelf`), and there the
  // row is listed on its own table. A row that only reaches this table must not
  // answer to a column of it: `/users?select=id,posts(*)` reaches `users.id`
  // through the `posts` key, and reading that as a relation name would turn the
  // request's every `id` filter into an embed of itself.
  if ((rel.role ?? 'forward') === 'inverse') return false;
  const keyColumns = rel.columns ?? [{ column: rel.sourceColumn, foreignColumn: rel.targetColumn }];
  return keyColumns.length === 1 && keyColumns[0]!.column === alias;
}

/**
 * The many-to-many view of an unqualified embed: a pair is a relation of the
 * table it starts from (`Plan.hs:700-708` `target == qiName relForeignTable`),
 * so it is selected by the name of the far table.
 *
 * Every pair that reaches the written name matches (`findRel` filters the
 * relation list by nothing else), so a junction reaching one far table through
 * several pairs is listed once per pair and `PGRST201` says they compete. A
 * view standing in for a table (`users_projects` pairs `projects` *and*
 * `projects_view` with `users`) is folded into one relationship by
 * `pairIdentity` before that verdict.
 */
function matchesM2M(table: TableMeta, rel: RelationMeta, alias: string): boolean {
  if (!isForwardRelation(table, rel)) return false;
  return rel.targetTable === alias;
}

/**
 * `Plan.hs:683-694`: a self reference names one table twice, so its two views
 * are told apart by the written name -- the table name alone for the
 * one-to-many one (`children:family_tree(*)`), the key column for the
 * many-to-one one (`parent(*)`) -- and anything else that names the key (its
 * constraint, its column) is the many-to-one one as well.
 */
function matchesSelf(rel: RelationMeta, tableName: string, alias: string): boolean {
  // `Plan.hs:683-694`, the hintless case of `findRel`:
  //
  //   target == qiName relForeignTable && isO2M card
  //     || matchFKSingleCol target card && isM2O card
  //
  // The two rows of a self reference name the same table, so the written name
  // is what tells them apart: the table's own name is the one-to-many row, the
  // key column the many-to-one one.
  // An inverse row (`addInverseRels` swapped its columns) answers to the table
  // name only; a forward row answers to the column its own key is on
  // (`matchFKSingleCol`, the second disjunct). The far column of a forward row
  // is the inverse row's key column, so reading either end would let the two
  // rows name each other.
  if (rel.role === 'inverse') return rel.sourceTable === tableName && alias === rel.sourceTable;
  const keyColumns = rel.columns ?? [{ column: rel.sourceColumn, foreignColumn: rel.targetColumn }];
  return rel.sourceTable === tableName && keyColumns.length === 1 && alias === rel.sourceColumn;
}

/** Whether `rel` is listed on `table` as the relation starting from it. */
function isForwardRelation(table: TableMeta, rel: RelationMeta): boolean {
  // `Relationship.hs` `relIsToOne`: a row that reaches this table is the inverse
  // reading of the key, one it starts from is a many-to-one (or one-to-one)
  // reading. The row records which it is (`addInverseRels`), so the direction
  // no longer has to be read off the list the object sits in.
  return rel.role !== 'inverse';
}

/**
 * The row of a relationship seen from the other table: the same key with its
 * two ends swapped, which turns a many-to-one into a one-to-many
 * (`SchemaCache.hs:508-512`). A self reference keeps its table, so the two
 * rows of it differ by direction alone (`Relationship.hs` `relIsSelf`).
 */
function inverseRow(relation: RelationMeta): RelationMeta {
  return {
    ...relation,
    role: 'inverse',
    sourceTable: relation.targetTable,
    sourceColumn: relation.targetColumn,
    targetTable: relation.sourceTable,
    targetColumn: relation.sourceColumn,
    // The view flags describe the ends, so they swap with them
    // (`addInverseRels` of `SchemaCache.hs` passes `fTableIsView tableIsView`).
    // Without this a row read from the real table names the view it reaches as
    // its *own* table, and the far-end test that excludes view relations
    // (`Plan.hs:704-708`) never sees it.
    tableIsView: relation.foreignTableIsView,
    foreignTableIsView: relation.tableIsView,
    columns: (relation.columns ?? [{ column: relation.sourceColumn, foreignColumn: relation.targetColumn }]).map(
      (pair) => ({ column: pair.foreignColumn, foreignColumn: pair.column }),
    ),
  };
}

/**
 * Marks every relation listed on a table with the direction that table reads
 * it in: the row a table starts from is `forward`, one that reaches it is
 * `inverse`. `addInverseRels` of PostgREST does the same by building a new
 * row whose ends `Relationship.hs` names; here the row keeps the fields it was
 * built with and records which reading of it this is.
 */
function assignRelationRoles(tables: Map<string, TableMeta>): void {
  for (const table of tables.values()) {
    for (const rel of table.forward) rel.role = 'forward';
    for (const rel of table.reverse) {
      if (!table.forward.includes(rel)) rel.role = 'inverse';
    }
  }
}

/** Whether `rel` is listed on `table` as the relation pointing at it. */
function isReverseRelation(table: TableMeta, rel: RelationMeta): boolean {
  return table.reverse.includes(rel);
}

/**
 * Whether `rel` is the one-to-many view of a foreign key -- the second row
 * `addInverseRels` of a many-to-one. A self reference lists that row on its own
 * table or, when the key belongs to a view, on the view alone.
 */
function isInverseRelation(table: TableMeta, rel: RelationMeta): boolean {
  return rel.role === 'inverse' && table.reverse.includes(rel) && !table.forward.includes(rel);
}

/**
 * The far table of a relation, from the perspective of `table`. Upstream stores
 * a many-to-many pair only on each of its two tables (`addM2MRels` plus
 * `addInverseRels`), so both the pair reaching a table and its inverse name the
 * table they start from; the other side is the far one.
 */
function farTable(table: TableMeta, rel: RelationMeta): string {
  return rel.sourceTable === table.name ? rel.targetTable : rel.sourceTable;
}

function isView(table: TableMeta | undefined): boolean {
  return table?.kind !== undefined && table.kind !== 'table';
}

/**
 * `PGRST201` (`Error.hs:248,261,283,405-426` `AmbiguousRelBetween`): every
 * candidate is listed in `details`, and the hint offers each one by its
 * constraint name (the junction table for a many-to-many pair).
 */
function ambiguousRelationError(
  schema: SchemaCache,
  table: TableMeta,
  alias: string,
  matched: readonly RelationMeta[],
): AnygrestError {
  // `findRel` reports the candidates in the order it filtered them, which is the
  // order of `allRels`: sorted by the derived `Ord` of the relationship, so a
  // constraint name decides first and the table list's own order -- the order
  // the cache built it in -- breaks the remaining ties (`Error.hs` prints the
  // list as it is given).
  const ordered = [...matched].sort(byConstraintOrder);
  const relHints = ordered.map((rel) => `'${alias}!${rel.junction !== undefined ? rel.junction.table : rel.name}'`);
  return new AnygrestError(
    300,
    'PGRST201',
    `Could not embed because more than one relationship was found for '${table.name}' and '${alias}'`,
    ordered.map((rel) => compressedRelation(schema, table, alias, rel)),
    `Try changing '${alias}' to one of the following: ${relHints.join(', ')}. Find the desired relationship in the 'details' key.`,
  );
}

/** `Error.hs:405-426` `compressedRel`: the object each `details` element holds. */
function compressedRelation(
  schema: SchemaCache,
  table: TableMeta,
  alias: string,
  rel: RelationMeta,
): Record<string, string> {
  // `Error.hs` `compressedRel` starts from the relation's own `relTable` and
  // `relForeignTable`, not from the table the request routed to.
  const format = (columns: readonly string[]): string => `(${columns.join(', ')})`;
  if (rel.junction !== undefined) {
    // `junColsSource` holds the junction column of the pair's source key; the
    // inverse pair carries `junColsTarget` there instead (`addInverseRels`).
    const junction = rel.junction;
    const forward = rel.sourceTable === table.name;
    const sourceKey = forward
      ? { name: junction.sourceName, columns: junction.sourceColumns }
      : { name: junction.targetName, columns: junction.targetColumns };
    const targetKey = forward
      ? { name: junction.targetName, columns: junction.targetColumns }
      : { name: junction.sourceName, columns: junction.sourceColumns };
    // `snd <$> junColsSource`: the junction side of each column pair.
    const junctionColumns = (key: { columns: Array<{ column: string; foreignColumn: string }> }): string[] =>
      key.columns.map((pair) => pair.column);
    return {
      cardinality: 'many-to-many',
      embedding: `${table.name} with ${alias}`,
      relationship:
        `${junction.table} using ${sourceKey.name}${format(junctionColumns(sourceKey))}` +
        ` and ${targetKey.name}${format(junctionColumns(targetKey))}`,
    };
  }
  // Both directions are stored as the foreign key (`addInverseRels`). `findRel`
  // hands `compressedRel` the relation from the origin table (`relTable`), so
  // the reverse view is read backwards: its own columns belong to `table` and
  // the key's to the far table.
  // Two directions decide two different things, so they are kept apart.
  // `stored` is which end the row is written on: an inverse row has its
  // endpoints swapped, so the columns are read backwards and its own columns
  // belong to `table`.
  const stored = rel.sourceTable === table.name;
  const pairs = (rel.columns ?? [{ column: rel.sourceColumn, foreignColumn: rel.targetColumn }]).map((pair) =>
    stored ? pair : { column: pair.foreignColumn, foreignColumn: pair.column },
  );
  const origin = table.name;
  const referenced = stored ? rel.targetTable : rel.sourceTable;
  // `toOne` is which way the key points, which is the row's own direction
  // (`addInverseRels` derives one row per reading and records which,
  // `assignRelationRoles`): an inverse row is one-to-many however the key it
  // came from was written (`departments_head_id_fkey` is one-to-many on
  // `agents`). Reading it off `sourceTable === table.name` called the inverse
  // row forward and then judged it by the *far* table's unique key.
  const toOne = rel.role !== 'inverse';
  // `allM2OandO2ORels` refines a many-to-one into a one-to-one when the key
  // columns are a primary or unique key of the referencing table (`first` has
  // two unique keys to `second`, so both views are one-to-one). A many-to-many
  // pair names the junction, not a key of either end.
  const keyOwner = toOne ? rel.sourceTable : rel.targetTable;
  const oneToOne =
    rel.cardinality === 'one' ||
    (toOne &&
      rel.junction === undefined &&
      isUniqueKey(schema.table(keyOwner) ?? table, pairs.map((pair) => pair.column)));
  return {
    cardinality: oneToOne ? 'one-to-one' : toOne ? 'many-to-one' : 'one-to-many',
    embedding: `${table.name} with ${alias}`,
    relationship:
      `${rel.name} using ${origin}${format(pairs.map((pair) => pair.column))}` +
      ` and ${referenced}${format(pairs.map((pair) => pair.foreignColumn))}`,
  };
}

/** The schema an instance serves unless `context.schema` says otherwise. */
export const DEFAULT_SCHEMA = 'public';

export interface IntrospectOptions {
  /**
   * Schema to read. PostgreSQL-family introspection otherwise uses
   * `current_schema()`, which is `public` on a login that only switches its
   * `search_path` per transaction (the PostgREST model).
   */
  schema?: string;
  /**
   * `db-extra-search-path` schemas. A `/rpc/<name>` call resolves against the
   * exposed schema *and* these, so their functions are introspected too.
   */
  extraSearchPath?: readonly string[] | undefined;
  /** Read the `/rpc` functions as well. Default: `true` for PostgreSQL only. */
  functions?: boolean;
}

/**
 * One saved cache, whether it describes the single schema of the first
 * format (tables, functions and relations at the top level) or one schema of
 * a multi-schema document (`schemas[].<field>`).
 *
 * `format` names this document's own shape; `version` is the anygrest release
 * that wrote it and a mismatch is only reported to the caller, so a host that
 * pins the release can still load it.
 */
export interface SchemaCacheSnapshot {
  format: 'anygrest.schema-cache';
  formatVersion: number;
  version: string;
  dialect: string;
  schema: string;
  tables: TableMeta[];
  functions: Array<[string, FunctionMeta[]]>;
  representations: Array<[string, DataRepresentation]>;
  mediaHandlers: MediaHandlerMeta[];
  returnedRelations: Array<[string, string]>;
  computedRelations: ComputedRelationMeta[];
  caseSensitiveNames: boolean;
  /**
   * SHA-256 of the snapshot's content, hex. The snapshot is trusted for
   * authorization-relevant metadata (which routines and tables are callable,
   * how they are planned), so it is loaded only when this digest matches the
   * document; an edited, truncated or stale file falls back to introspection
   * with a warning instead. Not a secret: it detects corruption and casual
   * tampering, not an attacker who can rewrite the file.
   */
  checksum?: string;
}

/**
 * Shape of the documents this module writes and reads (`SchemaCacheSnapshot.formatVersion`).
 * Version 2 adds the `checksum` over the content.
 */
export const SCHEMA_CACHE_FORMAT_VERSION = 2;

/** One schema of the document `serializeSchemaCaches` writes: a snapshot per served schema. */
export interface SchemaCacheSnapshotDocument {
  format: 'anygrest.schema-cache';
  formatVersion: number;
  version: string;
  dialect: string;
  /** One entry per served schema (`db-schemas`), in declaration order. */
  schemas: SchemaCacheSnapshot[];
  /** SHA-256 of the document's content, hex (see `SchemaCacheSnapshot.checksum`). */
  checksum?: string;
}

/**
 * The SHA-256 digest of a snapshot (or multi-schema document), hex. The
 * document is serialized with sorted keys and without any `checksum` field
 * (its own or those of its entries), so the digest does not depend on property
 * order, whitespace or whether the entries were sealed first: a round-trip
 * through `JSON.parse` / `JSON.stringify` reproduces it.
 */
export function schemaCacheChecksum(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value)).digest('hex');
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) {
    // An array hole or `undefined` element is written as `null` by
    // `JSON.stringify`, so the digest must spell it the same way.
    return `[${value.map((item) => (item === undefined || typeof item === 'function' ? 'null' : canonicalJson(item))).join(',')}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([key, item]) => key !== 'checksum' && item !== undefined && typeof item !== 'function')
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(',')}}`;
}

function withChecksum<T extends object>(document: T): T {
  return { ...document, checksum: schemaCacheChecksum(document) };
}

function checksumProblem(doc: { checksum?: unknown }): string | null {
  if (typeof doc.checksum !== 'string' || !/^[0-9a-f]{64}$/.test(doc.checksum)) {
    return 'the snapshot has no checksum (it was written by an older anygrest, or edited)';
  }
  if (doc.checksum !== schemaCacheChecksum(doc)) return 'the snapshot checksum does not match its content';
  return null;
}

/**
 * The package release that wrote a snapshot: `package.json`'s version. Read
 * lazily so a host without `node:fs` falls back to a placeholder instead of
 * failing to load the module.
 */
function packageVersion(): string {
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    const pkg = JSON.parse(readFileSync(join(here, '..', 'package.json'), 'utf8')) as { version?: string };
    return String(pkg.version ?? '0.0.0');
  } catch {
    return '0.0.0';
  }
}

/**
 * The cache as a plain JSON-safe object. It is the same metadata introspection
 * produced, minus the live connections and index structures the constructor
 * rebuilds: tables in their insertion order, functions and the other maps as
 * `[key, value]` pairs so a key that is not a string survives.
 */
export function serializeSchemaCache(cache: SchemaCache): SchemaCacheSnapshot {
  return withChecksum({
    format: 'anygrest.schema-cache' as const,
    formatVersion: SCHEMA_CACHE_FORMAT_VERSION,
    version: packageVersion(),
    dialect: String(cache.dialectName ?? cache.dialect),
    schema: cache.schema,
    tables: [...cache.tables.values()],
    functions: [...cache.functions],
    representations: [...cache.representations],
    mediaHandlers: [...cache.mediaHandlers],
    returnedRelations: [...cache.returnedRelations],
    computedRelations: cache.allComputedRelations(),
    caseSensitiveNames: cache.caseSensitiveNames,
  });
}

/**
 * Rebuilds a cache from its snapshot, checked against the connection it will
 * serve. Every reason the document cannot be trusted is returned as a message
 * rather than thrown so the caller can warn and fall back to introspection
 * (`schemaCache.load`). An empty list means the snapshot is usable.
 */
export function deserializeSchemaCache(
  snapshot: unknown,
  dialect: string,
  db: Knex | null = null,
): { cache?: SchemaCache; problems: string[] } {
  const problems: string[] = [];
  if (snapshot === null || typeof snapshot !== 'object') {
    return { problems: ['the file is not a JSON object'] };
  }
  const doc = snapshot as Partial<SchemaCacheSnapshot>;
  if (doc.format !== 'anygrest.schema-cache') {
    problems.push(`the file is not a anygrest schema cache (format ${JSON.stringify(doc.format)})`);
  }
  if (doc.formatVersion !== SCHEMA_CACHE_FORMAT_VERSION) {
    problems.push(`formatVersion ${String(doc.formatVersion)} is not ${SCHEMA_CACHE_FORMAT_VERSION}`);
  }
  if (doc.version !== packageVersion()) {
    problems.push(`the snapshot was written by anygrest ${String(doc.version)}, this is ${packageVersion()}`);
  }
  if (doc.dialect !== dialect) {
    problems.push(`the snapshot is for ${String(doc.dialect)}, this connection is ${dialect}`);
  }
  if (typeof doc.schema !== 'string' || !Array.isArray(doc.tables) || !Array.isArray(doc.functions)) {
    problems.push('the snapshot is missing schema, tables or functions');
  }
  const checksum = checksumProblem(doc);
  if (checksum !== null) problems.push(checksum);
  if (problems.length > 0) return { problems };

  const tables = new Map<string, TableMeta>();
  for (const table of doc.tables as TableMeta[]) {
    if (table && typeof table.name === 'string' && Array.isArray(table.columns)) tables.set(table.name, table);
  }
  const functions = new Map<string, FunctionMeta[]>(doc.functions as Array<[string, FunctionMeta[]]>);
  const representations = new Map<string, DataRepresentation>(doc.representations ?? []);
  const returnedRelations = new Map<string, string>(doc.returnedRelations ?? []);
  const cache = new SchemaCache(
    db,
    doc.dialect as Dialect,
    tables,
    functions,
    doc.schema as string,
    representations,
    doc.dialect as Dialect,
    doc.mediaHandlers ?? INITIAL_MEDIA_HANDLERS,
    returnedRelations,
    doc.caseSensitiveNames === true,
  );
  for (const relation of doc.computedRelations ?? []) cache.addComputedRelation(relation);
  return { cache, problems: [] };
}

/**
 * Every served schema as one JSON document. Two shapes are accepted back by
 * `deserializeSchemaCaches`: a single-schema snapshot (the top level is the
 * document) and this multi-schema document (`schemas`, one snapshot per
 * schema). `serializeSchemaCaches` always writes the latter, so a declaration
 * of one schema and a declaration of several round-trip the same way.
 */
export function serializeSchemaCaches(caches: readonly SchemaCache[]): SchemaCacheSnapshotDocument {
  const first = caches[0];
  return serializeSnapshotDocument(
    first === undefined ? '' : String(first.dialectName ?? first.dialect),
    caches.map(serializeSchemaCache),
  );
}

/**
 * Wraps already-serialized entries in the multi-schema document with a digest
 * over the whole. Exposed for callers that edit an entry before writing it
 * (a test, a migration tool); the document is unusable until re-sealed.
 */
export function serializeSnapshotDocument(
  dialect: string,
  schemas: readonly SchemaCacheSnapshot[],
): SchemaCacheSnapshotDocument {
  return withChecksum({
    format: 'anygrest.schema-cache' as const,
    formatVersion: SCHEMA_CACHE_FORMAT_VERSION,
    version: packageVersion(),
    dialect,
    schemas: [...schemas],
  });
}

/**
 * The schemas a stored document describes. A bare snapshot (`format`, with
 * tables at the top level) is one schema; a document is its `schemas` list.
 */
export function snapshotEntries(snapshot: unknown): unknown[] {
  if (snapshot === null || typeof snapshot !== 'object') return [];
  const doc = snapshot as { schemas?: unknown };
  return Array.isArray(doc.schemas) ? doc.schemas : [snapshot];
}

/** The schema name a snapshot describes, when it can be read (`undefined` otherwise). */
export function snapshotSchemaName(snapshot: unknown): string | undefined {
  if (snapshot === null || typeof snapshot !== 'object') return undefined;
  const schema = (snapshot as { schema?: unknown }).schema;
  return typeof schema === 'string' ? schema : undefined;
}

/**
 * Rebuilds every schema in a stored document, pairing each with the declared
 * name it was introspected for. A snapshot goes to the declared schema whose
 * `schema` matches it (Oracle names are upper-case, so that comparison folds
 * case); one that names no served schema is reported and dropped, which makes
 * the caller introspect that schema instead.
 */
export function deserializeSchemaCaches(
  snapshot: unknown,
  dialect: string,
  declared: readonly string[],
  db: Knex | null = null,
): { caches: Map<string, SchemaCache>; problems: string[] } {
  const caches = new Map<string, SchemaCache>();
  const problems: string[] = [];
  // A multi-schema document carries its own digest over every entry; a bare
  // single-schema snapshot is checked by `deserializeSchemaCache` above.
  if (snapshot !== null && typeof snapshot === 'object' && Array.isArray((snapshot as { schemas?: unknown }).schemas)) {
    const document = snapshot as { checksum?: unknown };
    const checksum = checksumProblem(document);
    if (checksum !== null) return { caches, problems: [checksum] };
  }
  const entries = snapshotEntries(snapshot);
  const remaining = new Set(declared);
  for (const entry of entries) {
    const { cache, problems: entryProblems } = deserializeSchemaCache(entry, dialect, db);
    if (!cache) {
      problems.push(...entryProblems);
      continue;
    }
    const wanted = cache.schema.toLowerCase();
    const match = [...remaining].find((name) => name.toLowerCase() === wanted);
    if (match === undefined) {
      problems.push(`the snapshot holds schema ${cache.schema}, which is not one of the served schemas (${declared.join(', ')})`);
      continue;
    }
    remaining.delete(match);
    caches.set(match, cache);
  }
  return { caches, problems };
}

export async function introspectSchema(db: Knex, dialect: Dialect, options: IntrospectOptions = {}): Promise<SchemaCache> {
  const format = typeof dialect === 'string' ? dialect : (dialect as { dialect: Dialect }).dialect;
  // The schema names become `search_path` entries and catalog scopes: an Oracle
  // statement cannot bind them at all, so a name that is not a plain identifier
  // fails the start here instead of being written into SQL.
  if (format === 'oracle') {
    if (options.schema) assertOracleIdentifier(options.schema, 'schema');
    for (const name of options.extraSearchPath ?? []) assertOracleIdentifier(name, 'extra search path schema');
  }
  const raw = foldRawSchema(await readRawSchema(db, dialect, options), format);
  const tables = new Map<string, TableMeta>();

  for (const [name, columns] of raw.columns) {
    // Relation names are keys exactly as the engine spells them (`key()`), so
    // `"Escap3e; Workaround2"` and `escap3e; workaround2` are two relations.
    const key = name;
    const relation = raw.relations.get(key);
    tables.set(key, {
      name: key,
      columns,
      // A view has no primary key; none is invented (PostgREST: `pk_cols` from
      // pg_constraint, which views do not have — SchemaCache.hs:644-660).
      primaryKey: raw.primaryKeys.get(key) ?? [],
      forward: [],
      reverse: [],
      ...(relation ? { kind: relation.kind, ...relation.capabilities } : {}),
    });
  }

  // A relation with no usable column (`CREATE TABLE private_table ()`) has no
  // row in the columns query but is still exposed, so a request for it reaches
  // the database and fails on privileges rather than as an unknown table
  // (`AuthSpec.hs:25-33`).
  for (const name of raw.relations.keys()) {
    // `raw.columns.has(name)` and not `tables.has(name)`: a relation whose
    // every column belongs to a dropped attribute keeps its empty array in
    // `raw.columns`, while the loop above only creates a table per column.
    if (raw.columns.has(name)) continue;
    const relation = raw.relations.get(name)!;
    tables.set(name, {
      name,
      columns: [],
      primaryKey: [],
      forward: [],
      reverse: [],
      kind: relation.kind,
      ...relation.capabilities,
    });
  }

  // The base type of a domain (recursively), so a column whose nominal type is
  // a domain can behave like the type it is built on — PostgREST reads the
  // same chain (`Catalog/Query.hs` `baseTypesCte`) into `Column.colType` while
  // `colNominalType` keeps the domain name (`SchemaCache.hs:587-599`).
  for (const columns of raw.columns.values()) {
    for (const column of columns) {
      const base = raw.baseTypes?.get(column.dataType);
      if (base) column.baseType = base;
    }
  }

  // A computed column is a function named after the table's row type
  // (`SchemaCache.hs:752-795` reads the same `pg_proc`/`pg_type` join).
  for (const [name, computed] of raw.computedColumns ?? []) {
    const table = tables.get(name);
    if (table) table.computedColumns = computed;
  }

  // Every engine with stored routines exposes them at `/rpc`; SQLite has none.
  const wantsFunctions = options.functions ?? dialect !== 'sqlite';
  const functions = wantsFunctions ? await readFunctions(db, dialect, options) : new Map<string, FunctionMeta[]>();

  const cache = new SchemaCache(
    db,
    dialect,
    tables,
    functions,
    servedSchema(dialect, options),
    raw.representations,
    typeof dialect === 'string' ? dialect : ((dialect as { dialect: Dialect }).dialect ?? 'postgres'),
    raw.mediaHandlers ?? INITIAL_MEDIA_HANDLERS,
    raw.returnedRelations ?? new Map(),
    raw.caseSensitiveNames === true,
  );
  // A computed relationship is a function from one relation's row type to
  // another's (`SchemaCache.hs:760-793` `computedRels`).
  for (const computed of raw.computedRelations?.values() ?? []) {
    for (const relation of computed) {
      if (cache.table(relation.sourceTable) && cache.table(relation.targetTable)) cache.addComputedRelation(relation);
    }
  }

  // A foreign key is one relation, however many columns it has: the rows of
  // `foreignKeys` are the column pairs of a constraint (a composite key has
  // one per position), grouped here by constraint name and table pair.
  const relations = new Map<string, ForeignKeyRow[]>();
  for (const fk of raw.foreignKeys) {
    const sourceTable = String(fk.sourceTable ?? '');
    const targetTable = String(fk.targetTable ?? '');
    if (!sourceTable || !targetTable || !String(fk.sourceColumn ?? '') || !String(fk.targetColumn ?? '')) continue;
    const key = `${sourceTable.toLowerCase()}\u0000${fk.name ?? ''}\u0000${targetTable.toLowerCase()}`;
    const rows = relations.get(key);
    if (rows) rows.push(fk);
    else relations.set(key, [fk]);
  }

  // `allM2OandO2ORels` orders by `conrelid, conname`: a table's position in the
  // catalogue, then the constraint's name. Relations are listed in that order
  // when an embed is ambiguous; the pairs of a junction come last.
  const sourceOrder = new Map([...relations.values()].map((rows) => [String(rows[0]!.sourceTable ?? ''), 0]));
  [...sourceOrder.keys()].sort((left, right) => left.localeCompare(right)).forEach((table, index) => sourceOrder.set(table, index));
  for (const [, rows] of relations) {
    const first = rows[0]!;
    const sourceTable = String(first.sourceTable ?? '');
    const targetTable = String(first.targetTable ?? '');
    // The relations map is keyed by the exact `relname` (`key()`), so an
    // identifier with upper-case letters (`"Escap3e;"`) has to be looked up as
    // it is spelled, not lower-cased (`SchemaCache.hs:101`). An engine whose
    // names are matched without regard to case keeps its relations under the
    // folded name (`foldRawSchema`), so there the folded spelling is the key.
    const lookup = (name: string): TableMeta | undefined =>
      tables.get(name) ?? tables.get(name.toLocaleLowerCase());
    const source = lookup(sourceTable);
    const target = lookup(targetTable);
    if (!source || !target) continue;

    const sourceColumn = findColumnMeta(source, String(first.sourceColumn));
    if (!sourceColumn) continue;

    if (!sourceColumn.isPrimaryKey) {
      sourceColumn.foreignKey = { table: target.name, column: String(first.targetColumn) };
    }
    // PostgREST refines a many-to-one into a one-to-one (`O2O`) when the fk
    // columns are the whole of a primary key / unique key of the source table
    // (`SchemaCache.hs` `allM2OandO2ORels`), not only when one column is unique.
    const keyColumns = rows.map((fk) => String(fk.sourceColumn));
    const isToOne = keyColumns.length > 0 ? isUniqueKey(source, keyColumns) : sourceColumn.isUnique;
    const relation: RelationMeta = {
      // A relation is named by its constraint, which the request writes as a
      // hint. Engines that match names without regard to case fold it like the
      // table names (`foldRawSchema`): Oracle spells every unquoted constraint
      // upper-case (`CAPITAL_COUNTRY_ID_FKEY`), the request writes it lower.
      name: raw.caseSensitiveNames === true || !isCaseInsensitive(dialect)
        ? String(first.name ?? '')
        : String(first.name ?? '').toLowerCase(),
      sourceTable: source.name,
      sourceColumn: sourceColumn.name,
      targetTable: target.name,
      targetColumn: String(first.targetColumn),
      cardinality: isToOne ? 'one' : 'many',
      columns: rows.map((fk) => ({
        column: String(fk.sourceColumn),
        foreignColumn: String(fk.targetColumn),
      })),
      sortOrder: (sourceOrder.get(sourceTable) ?? 0) * 1_000,
      role: 'forward',
    };


    source.forward.push(relation);
    target.reverse.push(inverseRow(relation));
  }

  // Upstream (`SchemaCache.hs:142-143`) runs
  // `addInverseRels $ addM2MRels tabsWViewsPks $ addViewM2OAndO2ORels keyDeps
  // m2oRels`: the view-derived relations come first, so `addM2MRels` sees them
  // as keys of their own, and every relation added after the foreign keys is
  // listed as a forward and a reverse row (`addInverseRels`).
  const viewKeyDeps = raw.viewKeyDeps ?? [];
  addViewPrimaryKeys(tables, viewKeyDeps);
  const viewRelations = addViewM2OAndO2ORels(viewKeyDeps, tables, raw.viewBaseForeignKeys ?? []);
  // Snapshot the foreign keys before the view relations join them: `addM2MRels`
  // reads its `rels` argument as the many-to-one/one-to-one set of the schema.
  // Restored to the global order of `allM2OandO2ORels` (`table_name,
  // conrelid, conname`): the lists were filled table by table, and that order is
  // what `addM2MRels` walks to derive the pairs it adds.
  const foreignKeyRelations = [...tables.values()]
    .filter((table) => !table.kind || table.kind === 'table')
    .flatMap((table) => table.forward)
    .filter((relation) => relation.junction === undefined)
    .sort((left, right) => (left.sortOrder ?? 0) - (right.sortOrder ?? 0));
  // A view standing in for a table this server does not expose keeps that table
  // as its other end: the relation is real (an embed through the view reads it)
  // but the table is not a resource, so it never reaches a route of its own.
  // A derived relation whose far end is not an exposed table is dropped: its
  // other end is a name the database may still hold a relation under (the view
  // standing in for it, or a table `options.tables` hid), and an embed would
  // read that relation in place of the hidden base table.
  const known = (name: string): TableMeta | undefined => tables.get(name) ?? tables.get(name.toLocaleLowerCase());
  const reachableViewRelations = viewRelations.filter(
    (relation) => !hiddenEndpoint(tables, relation.sourceTable) && !hiddenEndpoint(tables, relation.targetTable),
  );
  for (const relation of reachableViewRelations) {
    const source = known(relation.sourceTable);
    const target = known(relation.targetTable);
    if (!source || !target) continue;
    // `addInverseRels` lists every relation on both of its tables: the row
    // itself on the table it starts from and the inverse on the other one. The
    // inverse is a different direction of the same key, so it is not also added
    // to that table's forward list — a view-as-source relation is
    // many-to-one there and one-to-many on its target.
    source.forward.push(relation);
    target.reverse.push(inverseRow(relation));
  }
  addManyToManyRelations(tables, [...foreignKeyRelations, ...reachableViewRelations.filter((relation) => relation.junction === undefined)]);
  // `SchemaCache.hs:143`: addInverseRels is applied to the finished list of
  // relations, so every row reaching a table is a row of its own with its own
  // direction. The `role` it records is what lets the selection logic read
  // `relForeignTable` off the row instead of guessing it from which list the
  // object happens to sit in (`Relationship.hs:67-97`).
  assignRelationRoles(tables);

  // A set-returning function reports its type name; when that type is one of
  // the exposed tables the result can be selected like an entity.
  for (const candidates of functions.values()) {
    for (const candidate of candidates) {
      const target = tables.get(candidate.returnType);
      if (target && candidate.composite) candidate.returnType = target.name;
    }
  }

  const dialectName = typeof dialect === 'string' ? dialect : (dialect as { dialect: Dialect }).dialect;
  return cache;
}

/**
 * A relation's direction for the table being embedded from: many-to-one from
 * the foreign key's side, one-to-many from the other. A many-to-many relation is
 * listed once on each of the two tables, with `sourceTable` on the side that
 * owns the foreign key the relation starts from.
 */
/** The columns a relation joins on, from both of its ends. */
function relKeyColumns(relation: RelationMeta): Set<string> {
  const table = relation.sourceTable;
  const columns = new Set<string>([`${table}.${relation.sourceColumn}`]);
  const target = relation.targetTable;
  columns.add(`${target}.${relation.targetColumn}`);
  return new Set([...columns].map(matchableName));
}

/**
 * An identifier the way the engine compares it: PostgreSQL keeps a quoted name
 * as written (`"Escap3e;"`), while its unquoted names are already lower-case,
 * so the folded form serves both — the other engines' maps are folded whole
 * (`foldRawSchema`).
 */
function matchableName(name: string): string {
  return name.toLowerCase();
}

/** The column of a table, spelled as the engine reports it or folded to match. */
function findColumnMeta(table: TableMeta, name: string): ColumnMeta | undefined {
  return table.columns.find((column) => column.name === name) ?? table.columns.find((column) => matchableName(column.name) === matchableName(name));
}

/** Whether `paired` holds another relation of the same constraint and columns. */
function isPaired(paired: Map<string, RelationMeta[]>, relation: RelationMeta): boolean {
  const key = [relation.name, ...[...relKeyColumns(relation)].sort()].join('|');
  return (paired.get(key) ?? []).length > 1;
}

/**
 * Whether a reverse relation repeats a foreign key the table already holds:
 * the same constraint, joined on the same source columns from the other table
 * (`SchemaCache.hs` `addInverseRels`, which derives the reverse of every
 * relation from that relation's own columns).
 */
function hasInverse(forward: readonly RelationMeta[], reverse: RelationMeta): boolean {
  return forward.some(
    (rel) =>
      rel.sourceTable === reverse.targetTable &&
      rel.targetTable === reverse.sourceTable &&
      rel.name === reverse.name &&
      rel.sourceColumn === reverse.targetColumn &&
      rel.targetColumn === reverse.sourceColumn,
  );
}

/** True when `name` is a column of `table` itself — never a relation name. */
function isOwnColumn(table: TableMeta, name: string): boolean {
  return table.columns.some((column) => column.name === name);
}

function isForwardReference(table: TableMeta, meta: RelationMeta): boolean {
  if (meta.junction === undefined) {
    // A self reference is two rows over one key (`addInverseRels`), and the row
    // the request read is the one its written name selected: the key column
    // names the many-to-one row (`Plan.hs` `relIsToOne`), the table name the
    // inverse one. That is a property of the row, so it is read off it.
    return isForwardRelation(table, meta);
  }
  // A pair starts from its junction (`addM2MRels`), so the table whose own key
  // is the junction's first one lists it as a forward relation.
  return isForwardRelation(table, meta);
}

/**
 * Oracle has no bind placeholder for an identifier, so a schema, namespace or
 * package name ends up in the SQL text (unquoted in `ALTER SESSION`, the
 * catalog reads and the context package call). Only a plain identifier is
 * accepted, the same rule the Oracle session applies to role names.
 */
export function assertOracleIdentifier(value: string, label: string): void {
  if (!/^[A-Za-z_$][\w$]*$/.test(value)) throw new Error(`invalid Oracle ${label} name '${value}'`);
}

/**
 * The schema name requests must carry in `Accept-Profile` / `Content-Profile`.
 * Engines without a schema namespace (SQLite, MySQL, MSSQL, all of which serve
 * their default database) answer to PostgREST's default `public`.
 */
function servedSchema(dialect: Dialect, options: IntrospectOptions): string {
  // PostgreSQL keeps unquoted identifiers lower-case and Oracle upper-case,
  // so the configured name is folded the way the engine stores it.
  if (dialect === 'oracle') return (options.schema ?? DEFAULT_SCHEMA).toUpperCase();
  return options.schema ?? DEFAULT_SCHEMA;
}

/**
 * Reads the routines exposed at `/rpc`, grouped by (lower-case) name.
 *
 * PostgreSQL reads `pg_proc`; the other engines have their own catalogue (and
 * their own call shape, see `sql/rpc-read.ts` `buildCall`). SQLite has no
 * stored routines at all.
 */
async function readFunctions(db: Knex, dialect: Dialect, options: IntrospectOptions): Promise<Map<string, FunctionMeta[]>> {
  switch (dialect) {
    case 'postgres':
    case 'cockroachdb':
    case 'redshift':
      return readPostgresFunctions(db, options);
    case 'mysql':
    case 'mariadb':
      return readMysqlFunctions(db);
    case 'mssql':
      return readMssqlFunctions(db);
    case 'oracle':
      return readOracleFunctions(db, options);
    default:
      return new Map<string, FunctionMeta[]>();
  }
}

/** Reads `pg_proc` of the schemas `/rpc` resolves against (PostgreSQL family). */
async function readPostgresFunctions(db: Knex, options: IntrospectOptions): Promise<Map<string, FunctionMeta[]>> {
  const functions = new Map<string, FunctionMeta[]>();

  const rows = await queryRows<{
    name: string;
    argumentNames: unknown;
    argumentTypes: unknown;
    argumentModes: unknown;
    modeArgumentTypes: unknown;
    allArgumentNames: unknown;
    allArgumentNamesRaw: unknown;
    returnType: string;
    setReturning: unknown;
    returnsRecord: unknown;
    outParam: unknown;
    composite: unknown;
    volatility: string;
    variadic: unknown;
    defaults: unknown;
    requiredCount: unknown;
  }>(db, PG_FUNCTIONS_SQL, [functionSchemas(options)]);

  for (const row of rows) {
    const name = String(row.name).toLowerCase();
    const names = toArray(row.argumentNames);
    const rawNames = rawArgumentNames(row.allArgumentNamesRaw);
    const types = toArray(row.argumentTypes);
    const returnsRecord = toBool(row.returnsRecord);
    const outParam = toBool(row.outParam);
    const meta: FunctionMeta = {
      name,
      // `SchemaCache.hs` keys a routine by its name as written and calls it by
      // that name; the cache also keys the lower-case form so a request can
      // spell it either way, so the declared spelling is kept beside it.
      ...(String(row.name) !== name ? { declaredName: String(row.name) } : {}),
      arguments: types.map((type, index) => ({
        name: names[index] ? String(names[index]).toLowerCase() : null,
        type: String(type),
      })),
      returnType: String(row.returnType ?? 'void').replace(/^setof\s+/i, ''),
      setReturning: toBool(row.setReturning),
      composite: toBool(row.composite),
      volatile: String(row.volatility) === 'v',
      variadic: toBool(row.variadic),
      hasDefaults: toBool(row.defaults),
      requiredCount: Number(row.requiredCount ?? 0),
      ...(returnsRecord ? { returnsRecord: true } : {}),
      ...(outParam ? { outParam: true } : {}),
    };
    // The declared spelling of each IN parameter, which `arguments` lost to
    // lower case (`Plan.hs` calls a routine with the names as written).
    // Compare against the lower-cased name the cache keeps, not the raw array.
    if (rawNames.some((raw) => raw !== null && raw !== String(raw).toLowerCase())) {
      meta.rawArgumentNames = rawNames.map((raw) => (raw === null ? null : String(raw)));
    }
    const tableColumns = tableColumnsOf(row);
    if (tableColumns.length > 0) meta.tableColumns = tableColumns;
    const list = functions.get(name) ?? [];
    list.push(meta);
    functions.set(name, list);
  }
  return functions;
}

/**
 * The routines of MySQL/MariaDB's current database.
 *
 * `information_schema.PARAMETERS` holds one row per argument, plus a row at
 * `ORDINAL_POSITION = 0` for a function's return value. Only `FUNCTION`s are
 * read: `CALL` on a procedure takes no expression context, so a procedure
 * could not answer `/rpc` (PostgREST's model is a function returning a value).
 */
const MYSQL_FUNCTIONS_SQL = `
  SELECT r.ROUTINE_NAME AS \`routineName\`,
         r.ROUTINE_SCHEMA AS \`schemaName\`,
         r.DTD_IDENTIFIER AS \`returnType\`,
         r.IS_DETERMINISTIC AS \`deterministic\`,
         r.SQL_DATA_ACCESS AS \`dataAccess\`,
         p.ORDINAL_POSITION AS \`position\`,
         p.PARAMETER_NAME AS \`paramName\`,
         p.DTD_IDENTIFIER AS \`paramType\`
  FROM information_schema.ROUTINES r
  LEFT JOIN information_schema.PARAMETERS p
    ON p.SPECIFIC_SCHEMA = r.ROUTINE_SCHEMA AND p.SPECIFIC_NAME = r.SPECIFIC_NAME
  WHERE r.ROUTINE_SCHEMA = DATABASE() AND r.ROUTINE_TYPE = 'FUNCTION'
  ORDER BY r.ROUTINE_NAME, p.ORDINAL_POSITION
`;

async function readMysqlFunctions(db: Knex): Promise<Map<string, FunctionMeta[]>> {
  const rows = await queryRows<{
    routineName: string;
    schemaName: string | null;
    returnType: string | null;
    deterministic: string | null;
    dataAccess: string | null;
    position: number | string | null;
    paramName: string | null;
    paramType: string | null;
  }>(db, MYSQL_FUNCTIONS_SQL);

  const functions = new Map<string, FunctionMeta[]>();
  for (const row of rows) {
    const name = String(row.routineName);
    let meta = functions.get(name.toLowerCase())?.[0];
    if (meta === undefined) {
      // MySQL reports the declared `SQL_DATA_ACCESS` (default `CONTAINS SQL`)
      // and `IS_DETERMINISTIC`. Neither is PostgreSQL's volatility, so the
      // safe reading is used: a routine may write unless it says it only reads
      // and is deterministic.
      const access = String(row.dataAccess ?? '').toUpperCase();
      const deterministic = String(row.deterministic ?? '').toUpperCase() === 'YES';
      meta = {
        name,
        arguments: [],
        returnType: String(row.returnType ?? 'void'),
        setReturning: false,
        composite: false,
        volatile: access === 'MODIFIES SQL DATA' || (access !== 'NO SQL' && access !== 'READS SQL DATA' && !deterministic),
        variadic: false,
        hasDefaults: false,
        requiredCount: 0,
        ...(row.schemaName ? { schema: String(row.schemaName) } : {}),
      };
      functions.set(name.toLowerCase(), [meta]);
    }
    const position = Number(row.position ?? 0);
    if (position > 0 && row.paramName !== null && row.paramName !== '') {
      meta.arguments.push({ name: String(row.paramName).toLowerCase(), type: String(row.paramType ?? '') });
    }
  }
  // MySQL functions cannot declare default values.
  for (const list of functions.values()) for (const meta of list) meta.requiredCount = meta.arguments.length;
  return functions;
}

/**
 * The user functions of SQL Server's default schema (the schema an unqualified
 * call resolves against, `SCHEMA_NAME()`).
 *
 * `FN` is a scalar function (`sys.parameters.parameter_id = 0` describes the
 * return value); `IF`/`TF` are inline and multi-statement table-valued
 * functions, whose output columns live in `sys.columns`. T-SQL user-defined
 * functions cannot modify data, so every one of them is non-volatile.
 */
const MSSQL_FUNCTIONS_SQL = `
  SELECT o.name AS "name",
         s.name AS "schema",
         o.type AS "kind",
         p.parameter_id AS "position",
         p.name AS "paramName",
         LOWER(ty.name) AS "typeName",
         p.max_length AS "maxLength",
         p.precision AS "precision",
         p.scale AS "scale"
  FROM sys.objects o
  JOIN sys.schemas s ON s.schema_id = o.schema_id
  LEFT JOIN sys.parameters p ON p.object_id = o.object_id
  LEFT JOIN sys.types ty ON ty.user_type_id = p.user_type_id
  WHERE o.type IN ('FN', 'IF', 'TF') AND o.is_ms_shipped = 0
    AND s.name = ISNULL(SCHEMA_NAME(), 'dbo')
  ORDER BY o.name, p.parameter_id
`;

const MSSQL_FUNCTION_COLUMNS_SQL = `
  SELECT o.name AS "name",
         c.name AS "columnName",
         LOWER(ty.name) AS "typeName",
         c.max_length AS "maxLength",
         c.precision AS "precision",
         c.scale AS "scale"
  FROM sys.objects o
  JOIN sys.schemas s ON s.schema_id = o.schema_id
  JOIN sys.columns c ON c.object_id = o.object_id
  JOIN sys.types ty ON ty.user_type_id = c.user_type_id
  WHERE o.type IN ('IF', 'TF') AND o.is_ms_shipped = 0
    AND s.name = ISNULL(SCHEMA_NAME(), 'dbo')
  ORDER BY o.name, c.column_id
`;

interface MssqlTypeRow {
  typeName: string | null;
  maxLength: number | string | null;
  precision: number | string | null;
  scale: number | string | null;
}

/** SQL Server's spelling of a type with its length/precision modifiers. */
function mssqlTypeName(row: MssqlTypeRow): string {
  const type = String(row.typeName ?? '').toLowerCase();
  if (type === '') return '';
  const maxLength = Number(row.maxLength ?? 0);
  if (type === 'nvarchar' || type === 'nchar') return maxLength === -1 ? `${type}(max)` : `${type}(${maxLength / 2})`;
  if (type === 'varchar' || type === 'char' || type === 'binary' || type === 'varbinary') {
    return maxLength === -1 ? `${type}(max)` : `${type}(${maxLength})`;
  }
  if (type === 'decimal' || type === 'numeric') return `${type}(${row.precision ?? 18},${row.scale ?? 0})`;
  return type;
}

async function readMssqlFunctions(db: Knex): Promise<Map<string, FunctionMeta[]>> {
  const rows = await queryRows<MssqlTypeRow & { name: string; schema: string; kind: string; position: number | string | null; paramName: string | null }>(
    db,
    MSSQL_FUNCTIONS_SQL,
  );
  const columnRows = await queryRows<MssqlTypeRow & { name: string; columnName: string }>(
    db,
    MSSQL_FUNCTION_COLUMNS_SQL,
  );
  const columnsByFunction = new Map<string, Array<{ name: string; type: string }>>();
  for (const row of columnRows) {
    const list = columnsByFunction.get(String(row.name)) ?? [];
    list.push({ name: String(row.columnName), type: mssqlTypeName(row) });
    columnsByFunction.set(String(row.name), list);
  }

  const functions = new Map<string, FunctionMeta[]>();
  for (const row of rows) {
    const name = String(row.name);
    let meta = functions.get(name.toLowerCase())?.[0];
    if (meta === undefined) {
      const tableValued = String(row.kind) === 'IF' || String(row.kind) === 'TF';
      const tableColumns = columnsByFunction.get(name) ?? [];
      meta = {
        name,
        arguments: [],
        returnType: tableValued ? 'record' : 'void',
        setReturning: tableValued,
        composite: tableValued,
        volatile: false,
        variadic: false,
        hasDefaults: false,
        requiredCount: 0,
        ...(tableValued && tableColumns.length > 0 ? { tableColumns } : {}),
        ...(row.schema ? { schema: String(row.schema) } : {}),
      };
      functions.set(name.toLowerCase(), [meta]);
    }
    const position = Number(row.position ?? 0);
    if (position === 0) {
      // `parameter_id = 0` is the return value of a scalar function.
      if (!meta.setReturning) meta.returnType = mssqlTypeName(row) || 'void';
      continue;
    }
    if (position > 0) {
      // T-SQL declares parameters `@a`; the request names them without the
      // sigil, and a positional call never uses the name at all.
      const paramName = String(row.paramName ?? '').replace(/^@/, '').toLowerCase();
      if (paramName !== '') meta.arguments.push({ name: paramName, type: mssqlTypeName(row) });
    }
  }
  for (const list of functions.values()) for (const meta of list) meta.requiredCount = meta.arguments.length;
  return functions;
}

/**
 * The standalone functions of the served Oracle schema.
 *
 * `all_procedures` has one row per function (`procedure_name` is NULL for a
 * standalone routine; a package subprogram would name it, and a package is not
 * callable as `fn(...)`). `all_arguments` describes the arguments, with
 * `position = 0` holding the return value. A pipelined function's return is a
 * named collection type (`data_type = 'TABLE'`); `all_coll_types` maps it to
 * the row type whose `all_type_attrs` are the output columns.
 */
const ORACLE_FUNCTIONS_SQL = `
  SELECT p.object_name AS "name",
         p.owner AS "schema",
         p.pipelined AS "pipelined",
         p.deterministic AS "deterministic",
         a.position AS "position",
         a.argument_name AS "argumentName",
         a.data_type AS "dataType",
         a.in_out AS "inOut",
         a.type_owner AS "typeOwner",
         a.type_name AS "typeName",
         a.defaulted AS "defaulted",
         a.data_precision AS "dataPrecision",
         a.data_scale AS "dataScale"
  FROM all_procedures p
  JOIN all_arguments a
    ON a.owner = p.owner AND a.object_name = p.object_name AND a.subprogram_id = p.subprogram_id
  WHERE p.owner = ${ORACLE_SCOPE} AND p.object_type = 'FUNCTION' AND p.procedure_name IS NULL
    AND a.package_name IS NULL
  ORDER BY p.object_name, a.position
`;

const ORACLE_COLLECTION_SQL = `
  SELECT c.type_name AS "typeName",
         c.elem_type_owner AS "elemTypeOwner",
         c.elem_type_name AS "elemTypeName"
  FROM all_coll_types c
  WHERE c.owner = ${ORACLE_SCOPE}
`;

const ORACLE_TYPE_ATTRS_SQL = `
  SELECT t.type_name AS "typeName",
         t.attr_name AS "attrName",
         LOWER(t.attr_type_name) AS "attrType"
  FROM all_type_attrs t
  WHERE t.owner = ${ORACLE_SCOPE}
  ORDER BY t.type_name, t.attr_no
`;

/** Oracle's spelling of an argument type (the cast-free call never uses it). */
function oracleTypeName(row: { dataType: string | null; dataPrecision: number | string | null; dataScale: number | string | null }): string {
  const type = String(row.dataType ?? '').toLowerCase();
  if (type !== 'number' || row.dataPrecision === null) return type;
  const precision = Number(row.dataPrecision);
  const scale = Number(row.dataScale ?? 0);
  return scale === 0 ? `number(${precision})` : `number(${precision},${scale})`;
}

async function readOracleFunctions(db: Knex, options: IntrospectOptions): Promise<Map<string, FunctionMeta[]>> {
  // An empty scope means `SYS_CONTEXT('USERENV', 'CURRENT_SCHEMA')`, the schema
  // the introspection connection's login resolves unqualified names in.
  const scope = (options.schema ?? '').toUpperCase();
  const rows = await queryRows<{
    name: string;
    schema: string;
    pipelined: string | null;
    deterministic: string | null;
    position: number | string | null;
    argumentName: string | null;
    dataType: string | null;
    inOut: string | null;
    typeOwner: string | null;
    typeName: string | null;
    defaulted: string | null;
    dataPrecision: number | string | null;
    dataScale: number | string | null;
  }>(db, ORACLE_FUNCTIONS_SQL, [scope]);

  const collectionRows = await queryRows<{ typeName: string; elemTypeOwner: string | null; elemTypeName: string | null }>(
    db,
    ORACLE_COLLECTION_SQL,
    [scope],
  );
  const attrRows = await queryRows<{ typeName: string; attrName: string; attrType: string }>(
    db,
    ORACLE_TYPE_ATTRS_SQL,
    [scope],
  );
  const collections = new Map(collectionRows.map((row) => [String(row.typeName), row]));
  const attrs = new Map<string, Array<{ name: string | null; type: string }>>();
  for (const row of attrRows) {
    const list = attrs.get(String(row.typeName)) ?? [];
    list.push({ name: String(row.attrName), type: String(row.attrType) });
    attrs.set(String(row.typeName), list);
  }

  const functions = new Map<string, FunctionMeta[]>();
  for (const row of rows) {
    const name = String(row.name);
    let meta = functions.get(name.toLowerCase())?.[0];
    if (meta === undefined) {
      // Oracle reports only `DETERMINISTIC`; a routine that does not say so may
      // write, which is the PostgREST-safe reading (`volatile` only narrows the
      // `Allow` header, a request is never refused because of it).
      meta = {
        name,
        arguments: [],
        returnType: 'void',
        setReturning: false,
        composite: false,
        volatile: String(row.deterministic ?? '').toUpperCase() !== 'YES',
        variadic: false,
        hasDefaults: false,
        requiredCount: 0,
        ...(row.schema ? { schema: String(row.schema) } : {}),
      };
      functions.set(name.toLowerCase(), [meta]);
    }
    const position = Number(row.position ?? 0);
    if (position === 0) {
      const collection = row.dataType === 'TABLE' ? collections.get(String(row.typeName ?? '')) : undefined;
      const typeName = row.dataType === 'TABLE' ? collection?.elemTypeName : row.typeName;
      const tableColumns = typeName === null || typeName === undefined ? [] : (attrs.get(String(typeName)) ?? []);
      meta.setReturning = row.dataType === 'TABLE' || String(row.pipelined ?? '').toUpperCase() === 'YES';
      if (tableColumns.length > 0) {
        meta.composite = true;
        meta.returnType = 'record';
        meta.tableColumns = tableColumns.map((column) => ({ name: column.name ?? '', type: column.type }));
      } else if (!meta.setReturning) {
        meta.returnType = oracleTypeName(row) || 'void';
      } else {
        meta.composite = true;
        meta.returnType = 'record';
      }
      continue;
    }
    if (position > 0 && String(row.inOut ?? '').toUpperCase() !== 'OUT') {
      meta.arguments.push({
        // Oracle folds an unquoted parameter to upper case; the request names
        // it the way PostgreSQL's catalogue names a parameter, in lower case.
        name: row.argumentName === null ? null : String(row.argumentName).toLowerCase(),
        type: oracleTypeName(row),
      });
      if (String(row.defaulted ?? '').toUpperCase() === 'Y' && !meta.hasDefaults) {
        meta.hasDefaults = true;
        // `requiredCount` counts the leading parameters a caller must give;
        // Oracle's defaults are taken to be trailing like PostgreSQL's.
        meta.requiredCount = meta.arguments.length - 1;
      }
    }
  }
  for (const list of functions.values()) {
    for (const meta of list) if (!meta.hasDefaults) meta.requiredCount = meta.arguments.length;
  }
  return functions;
}

/**
 * The schemas a `/rpc/<name>` call resolves against: `db-schemas` first, then
 * `db-extra-search-path`. PostgREST searches the whole config on every call, so
 * a function in `public` is reachable from a `test`-scoped request.
 */
function functionSchemas(options: IntrospectOptions): string[] {
  const schemas = [options.schema, ...(options.extraSearchPath ?? [])].filter(
    (name): name is string => typeof name === 'string' && name !== '',
  );
  return [...new Set(schemas)];
}

/**
 * The schemas a view is resolved through (`configDbSchemas` plus
 * `configDbExtraSearchPath` of `allViewsKeyDependencies`, `SchemaCache.hs:809`).
 * They are bound as `regnamespace[]` arrays, so `current_schema()` stands in
 * for an unset schema and the exposed schema is always searched first.
 */
function viewSearchSchemas(options: IntrospectOptions): string[] {
  const schemas = functionSchemas(options);
  return schemas.length > 0 ? schemas : [''];
}

/**
 * The `RETURNS TABLE(...)` columns of a function: the `t` (and `b`, for an
 * `INOUT`) modes of `proargmodes`, paired with the type of each parameter.
 *
 * `proargmodes` covers every parameter, including the `o`/`b`/`t` ones that
 * are part of the result, so it only lines up with `proallargtypes` — the mode
 * list and the IN-only `proargtypes` are different lengths. A
 * `RETURNS TABLE(a int, b text)` declares no IN argument at all: its
 * `proargtypes` is empty while `proargmodes` is `{t,t}`. Pairing the two
 * skipped every column, and the result then had no names to `select`, filter
 * or order by. `modeArgumentTypes` is the `proallargtypes` list.
 */
function tableColumnsOf(row: {
  argumentModes: unknown;
  modeArgumentTypes: unknown;
  allArgumentNames?: unknown;
}): Array<{ name: string; type: string }> {
  const modes = toArray(row.argumentModes);
  const all = toArray(row.modeArgumentTypes);
  const names = toArray(row.allArgumentNames ?? []);
  if (modes.length === 0 || all.length === 0) return [];
  const columns: Array<{ name: string; type: string }> = [];
  for (let index = 0; index < modes.length && index < all.length; index++) {
    const mode = String(modes[index]);
    if (mode !== 't' && mode !== 'o' && mode !== 'b') continue;
    const columnName = names[index];
    // An OUT parameter the routine never named is column `f1`, `f2`, … —
    // PostgreSQL's own choice for an unnamed result column.
    columns.push({ name: columnName ? String(columnName) : `f${columns.length + 1}`, type: String(all[index] ?? '') });
  }
  return columns;
}

const PG_SCOPE = `COALESCE(NULLIF(?, '')::text, current_schema())`;

/*
 * `information_schema.parameters` hides nothing from a non-owner, but the
 * return type (`prorettype`, `proretset`) and volatility are only in
 * `pg_proc`; both are joined here. `?` is a PostgreSQL array of the schemas
 * the functions are callable from — `db-schemas` followed by
 * `db-extra-search-path`, which is what `/rpc/<name>` resolves against.
 */
/*
 * A parameter's type, with the two types PostgreSQL reports at their declared
 * length widened to the varying form that accepts any value: `bit` ignores
 * everything past its length and `character` pads to it, while
 * `bit varying`/`character varying` bind what the caller sent (`arguments`
 * CTE, `SchemaCache.hs:381-387` "convert types that ignore the length and
 * accept any value till maximum size").
 */
const PG_ARGUMENT_TYPE = `CASE t::regtype
           WHEN 'bit'::regtype THEN 'bit varying'
           WHEN 'bit[]'::regtype THEN 'bit varying[]'
           WHEN 'character'::regtype THEN 'character varying'
           WHEN 'character[]'::regtype THEN 'character varying[]'
           ELSE format_type(t, NULL)
         END`;

// `proargnames` holds an empty string for a parameter with no declared name, and
// both `Plan.hs:276-327` and `Error.hs:379-388` read that as no name at all
// (`ppName`), so `argumentNames` lists only a written one.
const PG_FUNCTIONS_SQL = `
  SELECT p.proname AS "name",
         p.proargnames::text[] AS "allArgumentNamesRaw",
         ARRAY(SELECT x FROM unnest(p.proargnames) WITH ORDINALITY AS t(x, i) WHERE x IS NOT NULL AND x <> '' ORDER BY i) AS "argumentNames",
         ARRAY(SELECT ${PG_ARGUMENT_TYPE} FROM unnest(p.proargtypes::oid[]) t) AS "argumentTypes",
         COALESCE(p.proargmodes::text[], ARRAY[]::text[]) AS "argumentModes",
         COALESCE(p.proargnames::text[], ARRAY[]::text[]) AS "allArgumentNames",
         -- The type of each parameter *by declared mode*. proargtypes holds
         -- the IN arguments only, so it cannot be paired with proargmodes
         -- (which covers o/b/t too): a RETURNS TABLE(a int, b text) leaves
         -- proargtypes empty and puts every type in proallargtypes
         -- (SchemaCache.hs:407-410 reads the latter).
         ARRAY(SELECT ${PG_ARGUMENT_TYPE} FROM unnest(p.proallargtypes::oid[]) t) AS "modeArgumentTypes",
         p.prorettype AS "returnTypeOid",
         format_type(p.prorettype, NULL) AS "returnType",
         p.proretset AS "setReturning",
         p.prorettype = 'pg_catalog.record'::regtype AS "returnsRecord",
         COALESCE(p.proargmodes::text[], ARRAY[]::text[]) && ARRAY['o', 'b']::text[] AS "outParam",
         ((p.prorettype IN (SELECT oid FROM pg_type WHERE typtype IN ('c', 'p'))
           AND p.prorettype <> 'pg_catalog.record'::regtype)
           -- A domain over a composite is a row value too; the driver still
           -- hands it back as its text form (RpcSpec "returns domain of
           -- composite type").
           OR (SELECT bt.typtype FROM pg_type d JOIN pg_type bt ON bt.oid = d.typbasetype
               WHERE d.oid = p.prorettype) = 'c'
           OR (p.proargmodes IS NOT NULL
             AND p.proargmodes && ARRAY['o', 'b']::"char"[])) AS "composite",
         p.provolatile AS "volatility",
         p.provariadic <> 0 AS "variadic",
         p.pronargdefaults > 0 AS "defaults",
         GREATEST(p.pronargs - p.pronargdefaults, 0) AS "requiredCount"
  FROM pg_proc p
  JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = ANY(COALESCE(NULLIF(?::text[], ARRAY[]::text[]), ARRAY[current_schema()::text]))
    AND p.prokind = 'f'
    AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e')
    -- callable (Catalog/Query.hs:119-125): every parameter named, or exactly
    -- one unnamed parameter of a type a body can carry. A routine whose only
    -- parameter is an unnamed integer cannot be called by any request, so the
    -- cache leaves it out -- and its name is then absent from the set noRpcHint
    -- suggests from (RpcSpec: unnamed_int_param must not be suggested for
    -- itself, and its own overloads must not become the parameter-list set).
    AND COALESCE(
      (SELECT CASE COUNT(*) - COUNT(x.name)
                WHEN 0 THEN true
                WHEN 1 THEN (array_agg(x.type))[1] IN ('bytea'::regtype, 'json'::regtype,
                                                       'jsonb'::regtype, 'text'::regtype,
                                                       'xml'::regtype)
                ELSE false
              END
       FROM unnest(p.proargnames, p.proargtypes) WITH ORDINALITY AS x(name, type, idx)),
      -- A routine with no parameters unnests no rows: COUNT(*) is 0, so it is
      -- callable.
      true)
  ORDER BY p.proname, p.oid
`;

/**
 * `proargnames` verbatim, so every position (including an unnamed argument, a
 * `NULL` slot) is addressable. `toArray` drops empty items.
 */
function rawArgumentNames(value: unknown): Array<string | null> {
  if (!Array.isArray(value)) return [];
  return value.map((item) => (item === null || item === '' ? null : String(item)));
}

function toArray(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (typeof value === 'string') {
    // PostgreSQL array literals: `{a,b}`.
    return value.replace(/^\{|\}$/g, '').split(',').filter((item) => item.length > 0);
  }
  return [];
}

interface ForeignKeyRow {
  name: string;
  /** The schema of each side; only the view-pairing read reports them. */
  sourceSchema?: string;
  targetSchema?: string;
  sourceTable: string;
  sourceColumn: string;
  targetTable: string;
  targetColumn: string;
  /** The table the constraint is written on; a composite key shares one. */
  sourceTables?: string[];
  /** The table the constraint points at; a composite key shares one. */
  targetTables?: string[];
}

/**
 * The order of an ambiguous embed's candidates.
 *
 * `getOverrideRelationshipsMap` ends every bucket with `sort`
 * (`SchemaCache.hs:165`) and `findRel` prints the bucket as it is
 * (`Plan.hs:645-730`), so `details` follow the derived `Ord` of
 * `Relationship`: it compares `relTable` (schema, name), then
 * `relForeignTable`, then the cardinality. An inverse `addInverseRels`
 * derived keeps its constraint name and points the other way, so the foreign
 * table decides first (`agents?select=*,departments(*)` prints the one-to-many
 * `departments_head_id_fkey` before `agents_department_id_fkey`).
 */
function byConstraintOrder(left: RelationMeta, right: RelationMeta): number {
  const pairText = (columns: Array<{ column: string; foreignColumn: string }>): string =>
    columns.map((pair) => `${pair.column}\u0000${pair.foreignColumn}`).join("\u0001");
  // `Relationship.hs:85` derives `Ord` over `relTable, relForeignTable,
  // relIsSelf, relCardinality, ...` and `Cardinality` declares `O2M` before
  // `M2O` (`Relationship.hs:89-98`). Both rows of one key name the same two
  // tables, so the cardinality is what separates them: the one-to-many row comes
  // first (`/agents?select=*,departments(*)` lists `departments_head_id_fkey`
  // before `agents_department_id_fkey`). `role` carries that direction, so it is
  // read here rather than derived from the endpoints, which `addInverseRels`
  // has already swapped.
  const kind = (rel: RelationMeta): string =>
    rel.junction !== undefined ? '4' : rel.role === 'inverse' ? '0' : String(rel.cardinality === 'one' ? 3 : rel.sourceTable === rel.targetTable ? 2 : 1);
  const key = (rel: RelationMeta): string => {
    const head = [kind(rel), rel.targetTable, rel.sourceTable].join("\u0002");
    if (rel.junction !== undefined) {
      const junction = rel.junction;
      return [head, junction.table, junction.sourceName, pairText(junction.sourcePairs), junction.targetName, pairText(junction.targetPairs)].join("\u0002");
    }
    return [head, rel.name, pairText(rel.columns ?? [{ column: rel.sourceColumn, foreignColumn: rel.targetColumn }])].join("\u0002");
  };
  const leftKey = key(left);
  const rightKey = key(right);
  return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0;
}

/**
 * The columns of a relation's key, in key order. Only the first pair's columns
 * were known before composite keys carried every pair.
 */
function relationPairs(meta: RelationMeta): Array<{ column: string; foreignColumn: string }> {
  return meta.columns ?? [{ column: meta.sourceColumn, foreignColumn: meta.targetColumn }];
}

/** The (target, source) column pairs of a foreign key, in key order. */
function foreignKeyPairs(
  name: string,
  foreignKeys: readonly ForeignKeyRow[],
  sourceTable: string,
  targetTable: string,
): Array<{ column: string; foreignColumn: string }> {
  return foreignKeys
    .filter(
      (fk) =>
        fk.name === name &&
        fk.sourceTable === sourceTable &&
        fk.targetTable === targetTable,
    )
    .map((fk) => ({
      column: fk.targetColumn,
      foreignColumn: fk.sourceColumn,
    }))
    .filter((pair) => pair.column !== '' && pair.foreignColumn !== '');
}

/**
 * Whether a relation is one of `junction`'s own foreign keys, seen from the table
 * it points at. `addM2MRels` replaces those keys with the pair it adds
 * (`SchemaCache.hs:515-535`), so a request that names the junction selects the
 * pair, and the intermediate key is not a candidate of its own.
 *
 * A table that is its own junction (`touched_files` embeds `files`) keeps its
 * keys: there the hint names the table being embedded through, not a pair.
 */
function isJunctionKey(junction: TableMeta | undefined, relation: RelationMeta): boolean {
  return (
    junction !== undefined &&
    relation.junction === undefined &&
    junction.name !== relation.sourceTable &&
    junction.forward.some(
      (key) =>
        key.name === relation.name &&
        key.sourceTable === relation.sourceTable &&
        key.targetTable === relation.targetTable,
    )
  );
}

/** Whether the columns are exactly a primary key or a unique key of the table. */
function isUniqueKey(table: TableMeta, columns: readonly string[]): boolean {
  const key = [...new Set(columns.map(matchableName))].sort();
  if (key.length === 0) return false;
  const same = (candidate: readonly string[]): boolean => {
    const unique = [...new Set(candidate.map(matchableName))].sort();
    return unique.length === key.length && unique.every((column, index) => column === key[index]);
  };
  if (table.primaryKey.length > 0 && same(table.primaryKey)) return true;
  // A key covering a column that is unique on its own is unique too, whatever
  // else it names: `isUnique` marks each column of a single-column unique
  // constraint (`first_second_id_1_key`), not the whole set of them.
  const uniqueColumns = new Set(
    table.columns.filter((column) => column.isUnique).map((column) => matchableName(column.name)),
  );
  return key.some((column) => uniqueColumns.has(column));
}

/**
 * Every reference a view gives a key column: one per view column that selects
 * it (`expandKeyDepCols` of `SchemaCache.hs`, `addViewM2OAndO2ORels`). A key
 * whose column is not exposed by the view contributes nothing.
 */
function expandKeyDepCols(dependency: ViewKeyDependency): string[][] | undefined {
  const lists: string[][] = [];
  for (const key of dependency.columns) {
    if (key.viewColumns.length === 0) return undefined;
    lists.push(key.viewColumns);
  }
  if (lists.length === 0) return undefined;
  // `traverse snd kdc`: the cartesian product, in key order.
  return lists.reduce<string[][]>((built, next) => built.flatMap((prefix) => next.map((column) => [...prefix, column])), [[]]);
}

/**
 * The view-over-key relations of `SchemaCache.hs` `addViewM2OAndO2ORels`,
 * applied to the foreign key relations of `tables`. For a many-to-one (or a
 * non-parent one-to-one) between a table and its foreign table:
 *
 * - a view that selects the key's own columns stands in for the source table,
 *   joined `(view column, foreign column)`;
 * - a view that selects the key's referenced columns stands in for the foreign
 *   table, joined `(table column, view column)`;
 * - when both exist, one relation reads view to view, joined
 *   `(source view column, foreign view column)`.
 *
 * The source cardinality is kept (`buildCard` upstream): a many-to-one stays
 * many-to-one, a one-to-one stays one-to-one.
 */
/**
 * A table the schema does not expose, standing for the far end of a key that was
 * read only so a view could pair with it (`PG_VIEW_BASE_FK_SQL`). It carries no
 * columns and is never registered in the schema, so it is not a route: only its
 * name is used, to keep a derived relation's other end addressable for embeds.
 */
function pseudoTable(name: string): TableMeta {
  const table = { name, kind: 'table' as const, columns: [], primaryKey: [], forward: [], reverse: [] } as unknown as TableMeta;
  // Not a route: only the far end of a derived relation.
  (table as unknown as { hidden?: boolean }).hidden = true;
  return table;
}

/**
 * A relation's far end that is not a table this server exposes (a table in a
 * schema it does not serve, or one `options.tables` hides). It is kept out of
 * every table's relation lists: an embed of it would be emitted as
 * `"<served schema>"."<name>"` and read whatever relation the database has
 * under that name — a view the request was never meant to reach.
 */
function hiddenEndpoint(schema: ReadonlyMap<string, TableMeta>, name: string): boolean {
  const table = schema.get(name) ?? schema.get(name.toLocaleLowerCase());
  return table === undefined || (table as unknown as { hidden?: boolean }).hidden === true;
}

export function addViewM2OAndO2ORels(
  keyDeps: readonly ViewKeyDependency[],
  tables: Map<string, TableMeta>,
  baseForeignKeys: readonly ForeignKeyRow[] = [],
): RelationMeta[] {
  if (keyDeps.length === 0) return [];
  const exposed = (name: string): TableMeta | undefined => tables.get(name) ?? tables.get(name.toLocaleLowerCase());
  // The far side of a derived pair. A view stands in for a table this server
  // does not expose (`private.books`), so the table only exists through the key
  // that was read for it; the pair keeps the base table as its other end and the
  // caller drops the relation (the table is not a route).
  const farSide = new Map<string, TableMeta>();
  const lookup = (name: string): TableMeta | undefined => {
    const table = exposed(name);
    if (table) return table;
    return farSide.get(name.toLowerCase());
  };
  const dependencies = new Map<string, ViewKeyDependency[]>();
  for (const dependency of keyDeps) {
    const key = `${dependency.baseTable.toLowerCase()}\u0000${dependency.constraint}\u0000${dependency.type}`;
    const listed = dependencies.get(key);
    if (listed) listed.push(dependency);
    else dependencies.set(key, [dependency]);
  }
  // A key is looked up by the table it stands on or the base table that table
  // is a view of: a relation may already name the view (`articleStars`), while
  // the key was read for the base table the view selects from
  // (`private.article_stars`).
  const viewDeps = (tableName: string, constraint: string, type: ViewKeyDep): ViewKeyDependency[] => {
    const lower = tableName.toLowerCase();
    const direct = dependencies.get(`${lower}\u0000${constraint}\u0000${type}`);
    if (direct !== undefined) return direct;
    const base = viewBaseOf.get(lower);
    if (base === undefined) return [];
    return dependencies.get(`${base}\u0000${constraint}\u0000${type}`) ?? [];
  };
  // The view that stands for a base table the server does not serve (`books` is
  // a view over `private.books`, and `private` is not served): the first exposed
  // view that repeats the table's columns. A key of the base table moves onto
  // that view, and a relation naming the base table is looked up as the view.
  const viewOfBase = new Map<string, string>();
  for (const dependency of keyDeps) {
    if (!exposed(dependency.viewTable)) continue;
    const lower = dependency.baseTable.toLowerCase();
    if (!viewOfBase.has(lower)) viewOfBase.set(lower, dependency.viewTable);
  }
  const relationView = (tableName: string): string => viewOfBase.get(tableName.toLowerCase()) ?? tableName;
  // The base table a view selects from, the other way round, so a key read for
  // the base table is found when the relation already names the view.
  const viewBaseOf = new Map<string, string>();
  for (const dependency of keyDeps) {
    const lower = dependency.viewTable.toLowerCase();
    if (!viewBaseOf.has(lower)) viewBaseOf.set(lower, dependency.baseTable.toLowerCase());
  }
  // A key whose table this server does not expose (private.books, read only by
  // the views over it) still pairs with those views: `PG_VIEW_BASE_FK_SQL` reads
  // it for exactly this, and the relation built from it is the base table's own
  // key, kept out of every table's lists by the caller.
  const baseSchemaOf = new Map<string, string>();
  for (const dependency of keyDeps) {
    if (!baseSchemaOf.has(dependency.baseTable.toLowerCase())) {
      baseSchemaOf.set(dependency.baseTable.toLowerCase(), dependency.baseSchema);
    }
  }
  const relationFromForeignKey = (name: string, rows: readonly ForeignKeyRow[]): RelationMeta | undefined => {
    const first = rows[0];
    if (!first) return undefined;
    return {
      name,
      // Sorts the key with the relations read by `PG_FK_SQL`, not after them
      // (`byConstraintOrder` compares `sortOrder ?? 0`).
      sortOrder: 0,
      sourceTable: String(first.sourceTable),
      sourceColumn: String(first.sourceColumn),
      targetTable: String(first.targetTable),
      targetColumn: String(first.targetColumn),
      cardinality: 'many',
      columns: rows.map((row) => ({ column: String(row.sourceColumn), foreignColumn: String(row.targetColumn) })),
    };
  };
  const groupedBaseKeys = new Map<string, ForeignKeyRow[]>();
  for (const row of baseForeignKeys) {
    const sourceSchema = String(row.sourceSchema ?? '');
    const sourceTable = String(row.sourceTable ?? '');
    if (!sourceSchema || !sourceTable) continue;
    // Upstream reads every key of the database. This read is narrowed to the
    // tables the served views select from plus the ones they themselves name,
    // so a key of an unrelated schema is not turned into a relation here.
    if (baseSchemaOf.get(sourceTable.toLowerCase()) !== sourceSchema && !exposed(sourceTable)) continue;
    const key = `${sourceSchema}\u0000${sourceTable.toLowerCase()}\u0000${String(row.name ?? '')}`;
    const rows = groupedBaseKeys.get(key);
    if (rows) rows.push(row);
    else groupedBaseKeys.set(key, [row]);
  }
  // A key read for a view's base table stands on the view: the view repeats
  // the base table's columns and names the key's columns its own, so it pairs
  // with the other end of the key exactly as an exposed table's key does. The
  // base table itself is never exposed (this read is what lets a view stand in
  // for a table of a schema the server does not serve), so it is not a route.
  const baseRels: RelationMeta[] = [];
  // The same key with its base table still in place: the key is a pair of the
  // served view that selects the base table (`FKDep`) *and* of the view that
  // stands for the table the key points at (`FKDepRef`), and upstream derives
  // both from the one `Relationship` on `relTable` (`addViewM2OAndO2ORels`
  // emits the `relTable` arm from `tableViewRels` too).
  const baseKeyRels: RelationMeta[] = [];
  for (const rows of groupedBaseKeys.values()) {
    const relation = relationFromForeignKey(String(rows[0]!.name ?? ''), rows);
    if (!relation) continue;
    // The base table is never exposed; the view that repeats its columns takes
    // its place, under the key's own column names.
    const firstView = viewOfBase.get(relation.sourceTable.toLowerCase());
    if (firstView === undefined) continue;
    // `SchemaCache.hs:453-455` seeds this pass with `m2oRels`, which reads
    // `pg_constraint` alone: one row per constraint, exposed or not. A base
    // table that *is* served already contributes its key through
    // `table.forward`, so seeding it again here would hand the same relation
    // to `viewRels` twice and derive the same view row twice. Coverage of the
    // key, not the base table's existence, is what decides it: an exposed
    // table still needs this seed when the key did not reach its list
    // (`contract` reaches `private.player`).
    const alreadySeeded = exposed(relation.sourceTable)?.forward.some((key) => key.name === relation.name) ?? false;
    if (!alreadySeeded) baseKeyRels.push({ ...relation, columns: relationPairs(relation).map((pair) => ({ ...pair })) });
    // The base table keeps its name here on purpose. Its columns are still the
    // base table's, so naming the view while keeping them would describe a
    // relationship no catalog holds -- a view column of the base table's name.
    // The derivation below rewrites both sides through the view's key
    // dependency, which is where upstream's viewTableM2O arm gets them
    // (SchemaCache.hs:468-477).
    baseRels.push(relation);
  }
  // `rels`: every many-to-one / one-to-one foreign key relation. A view's key
  // is included too: the columns a view selects from its base table are pairs
  // whose two sides may both be views (`odd_years_publications -> authors`),
  // which upstream's `allM2OandO2ORels` also reaches because it selects from
  // `pg_constraint` alone and looks the tables up afterwards.
  const rels: RelationMeta[] = [];
  for (const table of tables.values()) {
    rels.push(...table.forward);
  }
  rels.push(...baseRels, ...baseKeyRels);
  for (const relation of baseRels) {
    if (!farSide.has(relation.targetTable.toLowerCase())) {
      farSide.set(relation.targetTable.toLowerCase(), pseudoTable(relation.targetTable));
    }
    if (!farSide.has(relation.sourceTable.toLowerCase())) {
      farSide.set(relation.sourceTable.toLowerCase(), pseudoTable(relation.sourceTable));
    }
  }

  const derived: RelationMeta[] = [];
  for (const relation of rels) {
    if (relation.junction !== undefined) continue;
    const cols = relationPairs(relation);
    const cons = relation.name;
    // A key of a table this server does not expose (`private.books`) keeps that
    // table's name, which no route ever has, so the view is looked up as the
    // far end of the pair. The view takes the base table's place in the
    // relation, which is what a view over it means.
    // dependencies is keyed by the base table a view selects from, so the
    // base table's own name is what the lookup takes; the view replaces it in
    // the relation built below.
    // A source view stands in for `relTable`; it must select the key's own
    // columns (`(cons, FKDep)`).
    const sourceViews = viewDeps(relationView(relation.sourceTable), cons, 'f');
    // A target view stands in for `relForeignTable`; it must select the columns
    // the key references (`(cons, FKDepRef)`).
    const targetViews = viewDeps(relationView(relation.targetTable), cons, 'f_ref');
    const sourcePairs = sourceViews.flatMap((dependency) =>
      (expandKeyDepCols(dependency) ?? []).map((viewColumns) => ({ dependency, viewColumns })),
    );
    const targetPairs = targetViews.flatMap((dependency) =>
      (expandKeyDepCols(dependency) ?? []).map((viewColumns) => ({ dependency, viewColumns })),
    );

    for (const { dependency, viewColumns } of sourcePairs) {
      const view = lookup(dependency.viewTable);
      if (!view) continue;
      const pairs = cols.map((pair, index) => ({ column: viewColumns[index]!, foreignColumn: pair.foreignColumn }));
      derived.push({
        name: cons,
        sourceTable: view.name,
        sourceColumn: pairs[0]!.column,
        targetTable: relation.targetTable,
        targetColumn: pairs[0]!.foreignColumn,
        cardinality: relation.cardinality,
        columns: pairs,
        tableIsView: true,
      });
    }
    for (const { dependency, viewColumns } of targetPairs) {
      const view = lookup(dependency.viewTable);
      if (!view) continue;
      const pairs = cols.map((pair, index) => ({ column: pair.column, foreignColumn: viewColumns[index]! }));
      derived.push({
        name: cons,
        sourceTable: relation.sourceTable,
        sourceColumn: pairs[0]!.column,
        targetTable: view.name,
        targetColumn: pairs[0]!.foreignColumn,
        cardinality: relation.cardinality,
        columns: pairs,
        foreignTableIsView: true,
      });
    }
    for (const first of sourcePairs) {
      const view1 = lookup(first.dependency.viewTable);
      if (!view1) continue;
      for (const second of targetPairs) {
        const view2 = lookup(second.dependency.viewTable);
        if (!view2) continue;
        const pairs = cols.map((pair, index) => ({ column: first.viewColumns[index]!, foreignColumn: second.viewColumns[index]! }));
        derived.push({
          name: cons,
          sourceTable: view1.name,
          sourceColumn: pairs[0]!.column,
          targetTable: view2.name,
          targetColumn: pairs[0]!.foreignColumn,
          cardinality: relation.cardinality,
          columns: pairs,
          tableIsView: true,
          foreignTableIsView: true,
        });
      }
    }
  }
  return derived;
}

/**
 * Gives a view the base table's primary key columns, taking the first
 * reference per key column (`addViewPrimaryKeys` of `SchemaCache.hs`). Only
 * columns the view actually exposes are named, and the base key has to be
 * fully exposed (the SQL already rejects partial keys).
 */
function addViewPrimaryKeys(tables: Map<string, TableMeta>, keyDeps: readonly ViewKeyDependency[]): void {
  if (keyDeps.length === 0) return;
  const primaryDeps = new Map<string, ViewKeyDependency[]>();
  for (const dependency of keyDeps) {
    if (dependency.type !== 'p') continue;
    const name = dependency.viewTable.toLowerCase();
    const listed = primaryDeps.get(name);
    if (listed) listed.push(dependency);
    else primaryDeps.set(name, [dependency]);
  }
  for (const table of tables.values()) {
    // PostgREST's `tableIsView` is `relkind IN ('v','m')`; a foreign table is
    // not given a key it does not own.
    if (table.kind !== 'view' && table.kind !== 'materialized view') continue;
    const columns: string[] = [];
    for (const dependency of primaryDeps.get(table.name.toLowerCase()) ?? []) {
      for (const key of dependency.columns) {
        const first = key.viewColumns[0];
        if (first === undefined) continue;
        if (!findColumnMeta(table, first)) continue;
        columns.push(findColumnMeta(table, first)!.name);
      }
    }
    if (columns.length > 0) table.primaryKey = columns;
  }
}

/**
 * Many-to-many relations, as PostgREST's `addM2MRels` (`SchemaCache.hs:515-533`):
 * for every pair of foreign keys of a table that are distinct constraints and
 * whose columns are a subset of the table's primary key (`S.isSubsetOf jtCols
 * pkCols`), the two foreign tables get a relation that names the junction.
 *
 * Upstream is a list comprehension over the *whole* constraint list, keyed by
 * `(table, constraint)`, and it reads primary keys from the immutable table map.
 * It therefore never observes a relation it has itself added, and has no limit
 * on how many foreign keys a junction may have — the subset test is the only
 * filter. This keeps that shape: the foreign-key relations are snapshotted
 * first, then the many-to-many ones are derived from the snapshot, so the
 * result cannot depend on the order the tables are visited.
 */
function addManyToManyRelations(tables: Map<string, TableMeta>, baseRelations?: readonly RelationMeta[]): void {
  // Every foreign-key relation, before any many-to-many one is added — this is
  // upstream's `rels` argument, a list it never appends to. View-derived pairs
  // are not foreign keys: a view's key is a projection of one (`addViewM2OAndO2ORels`
  // runs before, as upstream does), and counting them would make a junction
  // look like it had more keys than it has.
  const foreignKeys: RelationMeta[] = [];
  if (baseRelations) {
    foreignKeys.push(...baseRelations);
  } else {
    for (const table of tables.values()) {
      // PostgREST only looks at tables: relations come from `pg_constraint`.
      if (table.kind && table.kind !== 'table') continue;
      foreignKeys.push(
        ...table.forward.filter(
          (relation) => relation.junction === undefined && relation.tableIsView !== true && relation.foreignTableIsView !== true,
        ),
      );
    }
  }
  // `indexedRels = HM.fromListWith (<>) $ fmap (relTable &&& pure) rels`.
  const byTable = new Map<string, RelationMeta[]>();
  for (const relation of foreignKeys) {
    const existing = byTable.get(relation.sourceTable);
    if (existing) existing.push(relation);
    else byTable.set(relation.sourceTable, [relation]);
  }

  /**
   * How many pairs `addM2MRels` derives over a junction: one per ordered
   * couple of distinct constraints, so two keys give one pair and four give
   * six. `cons` is the constraint with its columns (`cons1 /= cons2` compares
   * those, not the names), which is also the identity `listed` folds by.
   */
  const keyIdentity = (relation: RelationMeta): string =>
    `${relation.name}${relationPairs(relation).map((pair) => pair.column).join(",")}`;
  const pairsOver = (name: string): number => {
    const keys = (byTable.get(name) ?? []).length;
    return (keys * (keys - 1)) / 2;
  };

  const added: Array<{ source: TableMeta; target: TableMeta; relation: RelationMeta }> = [];
  for (const first of foreignKeys) {
    const junction = tables.get(first.sourceTable);
    if (!junction) continue;

    if (junction.primaryKey.length === 0) continue;
    const primaryKey = new Set(junction.primaryKey.map(matchableName));
    // `S.isSubsetOf jtCols pkCols`: every column of the foreign key is a
    // primary-key column. A composite key needs all of its columns in the key.
    const inPrimaryKey = (relation: RelationMeta): boolean => {
      const columns = relation.columns ?? [{ column: relation.sourceColumn }];
      return columns.length > 0 && columns.every(({ column }) => primaryKey.has(matchableName(column)));
    };
    if (!inPrimaryKey(first)) continue;
    // A key may itself reach a table through another key of the junction
    // (`touched_files.user_id` reaches `tasks` only together with `task_id`), so
    // the pair has to run from the table that key starts at and read the
    // junction by the columns the two keys share.
    const viaKey = (key: RelationMeta): RelationMeta | undefined => {
      if (key.targetTable === junction.name) return undefined;
      const keyColumns = new Set((key.columns ?? [{ column: key.sourceColumn }]).map((pair) => matchableName(pair.column)));
      return byTable.get(junction.name)?.find(
        (inner) =>
          inner.sourceTable === junction.name &&
          inner.targetTable === key.targetTable &&
          inner.name !== key.name &&
          (inner.columns ?? [{ column: inner.sourceColumn }]).some((pair) => keyColumns.has(matchableName(pair.column))),
      );
    };
    for (const second of byTable.get(junction.name) ?? []) {
      // `cons1 /= cons2`: two distinct constraints, never one paired with itself.
      if (keyIdentity(second) === keyIdentity(first)) continue;
      if (!inPrimaryKey(second)) continue;
      // `Relationship jt1 t … (M2M $ Junction jt1 cons1 cons2 cols fcols)`: the
      // pair runs from the first key's table (`relTable`, which the compressed
      // `details` print) to the junction's other table (`relForeignTable`).
      const source = tables.get(first.targetTable);
      const target = tables.get(second.targetTable);
      if (!source || !target) continue;
      // A key may reach its table through another key of the junction
      // (`touched_files.user_id` reaches `tasks` only together with `task_id`), so
      // a pair is read from the table that key starts at, joined by the columns
      // the two keys share. The junction column of each pair is the one the two
      // keys hold in common; the table column is the one the reaching key
      // points at.
      const firstVia = viaKey(first);
      const secondVia = viaKey(second);
      if (firstVia !== undefined || secondVia !== undefined) {
        const reachedOf = (
          key: RelationMeta,
          via: RelationMeta | undefined,
        ): { table: string; columns: Array<{ column: string; foreignColumn: string }> } => {
          if (via === undefined) return { table: key.targetTable, columns: relationPairs(key) };
          const own = new Set(relationPairs(key).map((pair) => matchableName(pair.column)));
          const shared = relationPairs(via)
            .filter((pair) => own.has(matchableName(pair.column)))
            .map((pair) => ({ column: pair.column, foreignColumn: pair.column }));
          return { table: via.targetTable, columns: shared };
        };
        const reachedFirst = reachedOf(first, firstVia);
        const reachedSecond = reachedOf(second, secondVia);
        const chainedSource = tables.get(reachedFirst.table);
        const chainedTarget = tables.get(reachedSecond.table);
        if (!chainedSource || !chainedTarget) continue;
        added.push({
          source: chainedSource,
          target: chainedTarget,
          relation: {
            name: first.name,
            sourceTable: chainedSource.name,
            sourceColumn: reachedFirst.columns[0]?.foreignColumn ?? first.sourceColumn,
            targetTable: chainedTarget.name,
            targetColumn: reachedSecond.columns[0]?.foreignColumn ?? second.sourceColumn,
            cardinality: 'many',
            junction: {
              table: junction.name,
              sourceName: first.name,
              targetName: second.name,
              sourceColumns: reachedFirst.columns,
              targetColumns: reachedSecond.columns,
              sourcePairs: reachedFirst.columns,
              targetPairs: reachedSecond.columns,
              pairCount: pairsOver(junction.name),
            },
            sortOrder: 9_000_000 + junction.forward.indexOf(first) * 1_000 + junction.forward.indexOf(second),
          },
        });
        continue;
      }
      added.push({
        source,
        target,
        relation: {
          name: first.name,
          sourceTable: source.name,
          sourceColumn: first.sourceColumn,
          targetTable: target.name,
          targetColumn: second.sourceColumn,
          cardinality: 'many',
          junction: {
            table: junction.name,
            // `junConstraint1`/`junColsSource` belong to the first key, the one
            // on the pair's `relTable` side.
            sourceName: first.name,
            targetName: second.name,
            sourceColumns: relationPairs(first),
            targetColumns: relationPairs(second),
            sourcePairs: relationPairs(first),
            targetPairs: relationPairs(second),
            pairCount: pairsOver(junction.name),
          },
          // `addM2MRels` derives the pairs from its `rels` list, the junction's
          // own keys in the introspected order (`fold $ HM.lookup jt1
          // indexedRels`), so the first key's position is what orders them.
          sortOrder: 9_000_000 + junction.forward.indexOf(first) * 1_000 + junction.forward.indexOf(second),
        },
      });
    }
  }

  // Applied only once every pair is known, so no lookup above can see them.
  // Each table gets the pair it starts from as a forward relation
  // (`<table>?select=*,<related>(*)`), which is what upstream's `addM2MRels`
  // adds, and its mirror -- the same relationship read from the other table --
  // as the reverse relation `addInverseRels` adds for every many-to-one.
  // `addM2MRels` derives a two-key junction's pair from both directions, so the
  // same pair arrives twice; a forward list holds one row per pair, while the
  // reverse list keeps the pair and its mirror apart.
  // `addM2MRels` folds by `cons1 /= cons2`, where `cons = (constraint,
  // columns)`: a junction with two keys to each end (site_id_1, site_id_2,
  // project_id_1, project_id_2) derives four pairs, the same-table ones
  // included. A pair is one junction and one key of each side, so its ends
  // with the two constraint names name it without reading the key direction
  // again (a junction's keys derive it twice, once per direction).
  const listed = (rows: RelationMeta[], candidate: RelationMeta): boolean =>
    rows.some(
      (row) =>
        row.junction?.table === candidate.junction?.table &&
        row.sourceTable === candidate.sourceTable &&
        row.targetTable === candidate.targetTable &&
        // One junction, one key of each side: the pair read from either end.
        ((row.junction?.sourceName === candidate.junction?.sourceName &&
          row.junction?.targetName === candidate.junction?.targetName) ||
          (row.junction?.sourceName === candidate.junction?.targetName &&
            row.junction?.targetName === candidate.junction?.sourceName)),
    );
  for (const { source, target, relation } of added) {
    const inverse = inversePair(relation);
    // `addInverseRels` builds a row of its own for every table it reaches, so no
    // two lists ever share one object. A shared row would carry one `role` for
    // both readings, and the table that starts it would be told it is the
    // inverse of itself.
    if (!listed(source.forward, relation)) source.forward.unshift({ ...relation, role: 'forward' });
    if (!listed(target.forward, inverse)) target.forward.unshift({ ...inverse, role: 'forward' });
    if (!listed(source.reverse, relation)) source.reverse.unshift({ ...relation, role: 'inverse' });
    if (!listed(target.reverse, inverse)) target.reverse.unshift({ ...inverse, role: 'inverse' });
    if (!listed(source.reverse, inverse)) source.reverse.unshift({ ...inverse, role: 'inverse' });
    if (!listed(target.reverse, relation)) target.reverse.unshift({ ...relation, role: 'inverse' });
  }
}

/**
 * The inverse of a many-to-many pair (`addInverseRels`): the same junction,
 * read from the other table, so the two keys swap sides and the cardinality
 * keeps `junColsSource` on the key that belongs to the table holding the row.
 */
/**
 * The identity of a relationship, used to recognise the rows that describe the
 * same one: a junction's two key directions derive a pair twice, and a
 * many-to-one is listed as a forward and a reverse row (`addInverseRels`).
 */
function pairIdentity(rel: RelationMeta): string {
  // Every column of a composite key takes part: two keys between the same tables
  // that share their first column (`(t1_a1, t1_b1)` and `(t1_a1, t1_b2)`) are
  // distinct relationships, and `sourceColumn` holds only the first pair.
  if (rel.junction === undefined) {
    const pairs = (rel.columns ?? [{ column: rel.sourceColumn, foreignColumn: rel.targetColumn }])
      .map((pair) => `${pair.column}|${pair.foreignColumn}`)
      .join(",");
    return `${rel.sourceTable}|${pairs}|${rel.targetTable}|${rel.name}`;
  }
  const { table, sourceName, targetName } = rel.junction;
  // `addM2MRels` derives a pair from both key directions, and `cons1 /= cons2`
  // keeps the same junction's keys apart by their columns (`site_id_1` pairs
  // with `project_id_1` and with `project_id_2`), so the key names are part of
  // the identity: four keys on a junction are six pairs, not one.
  return `${table}|${[sourceName, targetName].sort().join("|")}`;
}

function inversePair(relation: RelationMeta): RelationMeta {
  const junction = relation.junction!;
  return {
    ...relation,
    sourceTable: relation.targetTable,
    sourceColumn: relation.targetColumn,
    targetTable: relation.sourceTable,
    targetColumn: relation.sourceColumn,
    junction: {
      table: junction.table,
      sourceName: junction.targetName,
      targetName: junction.sourceName,
      sourceColumns: junction.targetColumns,
      targetColumns: junction.sourceColumns,
      sourcePairs: junction.targetPairs,
      targetPairs: junction.sourcePairs,
      ...(junction.pairCount === undefined ? {} : { pairCount: junction.pairCount }),
    },
  };
}

interface RawRelation {
  kind: RelationKind;
  capabilities: TableCapabilities;
}

/**
 * How an aggregate renders a relation or a routine's result (`MediaHandler`,
 * `Catalog/Routine.hs:96-107`). A custom handler calls the aggregate's state
 * function with the relation's row (or the scalar) and its transition state;
 * the three builtins are the ones `SchemaCache.hs:996-1020` adds to every
 * relation.
 */
export type LegacyHandler =
  | { kind: 'aggregate'; schema: string; name: string }
  | { kind: 'geojson' }
  | { kind: 'csv' }
  | { kind: 'json' };

/** The handler a media type resolves to before it is rendered. */
export interface MediaHandlerMeta {
  /**
   * `RelIdentifier` of the handler: the relation's `reltype` name, `anyelement`
   * (`RelAnyElement`), or — for a function handler — the scalar type the
   * routine returns (`SchemaCache.hs:1064-1080`).
   */
  target: { relation?: string; anyElement?: true; type?: string };
  /**
   * The routine a wildcard-domain handler belongs to
   * (`SchemaCache.hs:1064-1080`): its key is `(RelId <routine>, MTAny)`, so the
   * routine name is what the wildcard probe looks up.
   */
  function?: string;
  /** Set when the handler's domain is the wildcard `*` + `/` + `*`. */
  wildcard?: true;
  /** Set on the `initialMediaHandlers` entries, which render the builtin way. */
  initial?: true;
  /**
   * The handler's domain is built on `jsonb`, so its value is written in the
   * `jsonb` binary representation and the body starts with its version byte
   * (`\x01`, the `SOH` of PostgREST's custom media output).
   */
  jsonbBody?: true;
  /** The media type as `decodeMediaType` reads the domain name. */
  media: string;
  handler: LegacyHandler;
  /** `not proretset`: set on the function handlers of the union's second arm. */
  scalarFunction?: boolean;
}

/**
 * One entry of the data representation map (`Catalog/Representations.hs`
 * `DataRepresentation`): an `IMPLICIT` cast function from `sourceType` to
 * `targetType`. Both are `format_type` names (`color`, `json`, `"text/csv"`).
 */
export interface DataRepresentation {
  sourceType: string;
  targetType: string;
  /**
   * The function as `regprocedure` spells it: schema-qualified, with its
   * argument type — `public.isodate(json)`. The argument is what resolves an
   * overloaded function: the same `"json"` implements every domain's formatter.
   */
  castFunction: string;
  /** The function's name, schema-qualified (`public.isodate`). */
  castProcedure: string;
}
interface RawSchema {
  /** Keyed by the relation name the engine reports. */
  columns: Map<string, ColumnMeta[]>;
  primaryKeys: Map<string, string[]>;
  foreignKeys: ForeignKeyRow[];
  /** Keyed by relation name; absent entries are plain tables. */
  relations: Map<string, RawRelation>;
  /** The data representations of the schema, keyed by lower-case `<source> <target>`. */
  representations?: Map<string, DataRepresentation>;
  /** Domain (nominal type name) -> its base type name; only domains with a base. */
  baseTypes?: Map<string, string>;
  /** Computed columns of each relation, keyed by relation name. */
  computedColumns?: Map<string, ComputedColumnMeta[]>;
  /** Computed relationships of each relation, keyed by relation name. */
  computedRelations?: Map<string, ComputedRelationMeta[]>;
  /** MySQL: no aggregates as media handlers, so this stays unset. */
  mediaHandlers?: MediaHandlerMeta[];
  /**
   * How a view's columns select the key columns of its base tables
   * (`SchemaCache.hs` `allViewsKeyDependencies`).
   */
  viewKeyDeps?: ViewKeyDependency[];
  /**
   * The foreign keys of the tables `viewKeyDeps` shows a view reading, from
   * any schema: they only let a view stand in for its base table and are never
   * registered as relations of that table.
   */
  viewBaseForeignKeys?: ForeignKeyRow[];
  /** Domain type name -> the relation its base row type names; see `PG_RETURNED_RELATIONS_SQL`. */
  returnedRelations?: Map<string, string>;
  /** The engine keeps identifier case (`lower_case_table_names = 0`). */
  caseSensitiveNames?: boolean;
}

/**
 * Re-keys the raw maps of every engine but PostgreSQL.
 *
 * The engines that compare identifiers without regard to case
 * (`CASE_INSENSITIVE_RELATIONS`) are read with their lower-case REST names, as
 * they always were, and so are the PostgreSQL-family engines whose introspection
 * keeps each name as written (CockroachDB and Redshift read PostgreSQL's
 * catalogs but report a name folded differently). PostgreSQL keeps every name
 * as `pg_class` spells it (`SchemaCache.hs:101`).
 */
function foldRawSchema(raw: RawSchema, dialect: string): RawSchema {
  if (dialect === 'postgres') return raw;
  if (raw.caseSensitiveNames) return raw;
  // Oracle stores a quoted identifier with the spelling it was created with
  // (`"UnitTest"`), and only an unquoted name is stored upper-case. A
  // mixed-case name is therefore a quoted one, whose spelling SQL must keep:
  // folding it would ask for `"UNITTEST"`, which does not exist.
  const fold = (name: string): string =>
    dialect === 'oracle' && name !== name.toLowerCase() && name !== name.toUpperCase()
      ? name
      : name.toLowerCase();
  const foldMap = <T>(source: Map<string, T>): Map<string, T> =>
    new Map([...source].map(([name, value]) => [fold(name), value]));
  return {
    ...raw,
    columns: foldMap(raw.columns),
    primaryKeys: foldMap(raw.primaryKeys),
    relations: foldMap(raw.relations),
    ...(raw.computedColumns ? { computedColumns: foldMap(raw.computedColumns) } : {}),
  };
}

async function readRawSchema(db: Knex, dialect: DialectInfo, options: IntrospectOptions = {}): Promise<RawSchema> {
  const name = typeof dialect === 'string' ? dialect : dialect.dialect;
  switch (name) {
    case 'postgres':
    case 'redshift':
      return readPostgresSchema(db, { schema: options.schema });
    case 'cockroachdb':
      return readPostgresSchema(db, { cockroach: true, schema: options.schema });
    case 'mysql':
    case 'mariadb':
      return readMysqlSchema(db);
    case 'mssql':
      return readMssqlSchema(db, options.schema);
    case 'oracle':
      return readOracleSchema(db, options.schema);
    default:
      return readSqliteSchema(db);
  }
}

interface ColumnInfoRow {
  table: string;
  name: string;
  dataType: string;
  nullable: boolean;
  defaultValue: unknown;
  isGenerated: boolean;
  isPrimaryKey: boolean;
  isUnique: boolean;
  /** Type name without modifiers (PostgreSQL only). */
  formatType?: string;
}

function makeColumn(row: ColumnInfoRow): ColumnMeta {
  // A column keeps the spelling the engine reports, which a PostgreSQL request
  // has to use (`Server Today` and `"Just A Server Model"`). Oracle reports
  // unquoted identifiers upper-case and its REST names are those; the engines
  // that match without regard to case are read with lower-case names
  // (`foldRawSchema`).
  return { ...row, name: row.name, foreignKey: null };
}

// ---------------------------------------------------------------------------
// PostgreSQL
// ---------------------------------------------------------------------------

/*
 * `information_schema` only shows constraints the *current role* may see, which
 * hides every foreign key from a PostgREST-style login such as `authenticator`
 * (it owns nothing in the exposed schema). The system catalogs have no such
 * filter, so keys, unique columns and foreign keys are read from `pg_catalog`.
 *
 * `?` is the schema to read; an empty string means `current_schema()`.
 *
 * A partition *child* is not a table of its own in the schema cache. PostgREST's
 * `tablesSqlQuery` ends with the same condition (`SchemaCache.hs:702`,
 * `AND not c.relispartition`), and its partition specs depend on it:
 * `car_models_default?select=…` and `car_model_sales_202101?select=…` are
 * answered `PGRST205`, never with rows, and a partition can be embedded neither
 * as a parent nor as a child (`QuerySpec.hs:951-1007`, "cannot request a
 * partition as parent"). The parent (`relkind = 'p'`) stays in the cache, and it
 * already covers its children's rows, so no rows are lost.
 */

const PG_COLUMNS_SQL = `
  SELECT c.relname AS "table",
         a.attname AS "name",
         format_type(a.atttypid, a.atttypmod) AS "dataType",
         NOT (a.attnotnull OR (t.typtype = 'd' AND t.typnotnull)) AS "nullable",
         pg_get_expr(d.adbin, d.adrelid) AS "defaultValue",
         (a.attidentity <> '' OR pg_get_expr(d.adbin, d.adrelid) LIKE 'nextval%') AS "isGenerated",
         (COALESCE(pk.is_primary, false) OR vpk.keyname IS NOT NULL) AS "isPrimaryKey",
         COALESCE(uq.is_unique, false) AS "isUnique"
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
  JOIN pg_type t ON t.oid = a.atttypid
  LEFT JOIN pg_attrdef d ON d.adrelid = c.oid AND d.adnum = a.attnum
  LEFT JOIN (
    SELECT i.indrelid, a2.attname, true AS is_primary
    FROM pg_index i
    JOIN pg_attribute a2 ON a2.attrelid = i.indrelid AND a2.attnum = ANY (i.indkey)
    WHERE i.indisprimary
  ) pk ON pk.indrelid = c.oid AND pk.attname = a.attname
  -- A view exposes its base relation's key: PostgREST reads the primary keys of
  -- the tables a view selects from (allViewsKeyDependencies,
  -- SchemaCache.hs:800-900) and names them in the view's Location
  -- (InsertSpec.hs:907 "returns a location header with pks from both tables").
  -- Only a base table whose every key column the view exposes under the same
  -- name, and not through a join that duplicates rows, counts.
  -- pg_rewrite/pg_depend is read rather than information_schema
  -- .view_column_usage, which hides every object the current role does not
  -- own (a PostgREST login owns nothing in the exposed schema).
  LEFT JOIN (
    SELECT v.view_id, k.attname AS keyname
    FROM (
      SELECT c2.oid AS view_id
      FROM pg_class c2
      WHERE c2.relkind = 'v'
    ) v
    JOIN pg_rewrite rw ON rw.ev_class = v.view_id
    JOIN pg_depend dep ON dep.classid = 'pg_rewrite'::regclass
                      AND dep.objid = rw.oid
                      AND dep.refclassid = 'pg_class'::regclass
                      AND dep.refobjsubid > 0
    JOIN pg_class b ON b.oid = dep.refobjid AND b.relkind IN ('r', 'p')
    JOIN pg_attribute ba ON ba.attrelid = b.oid AND ba.attnum = dep.refobjsubid
    JOIN pg_attribute va ON va.attrelid = v.view_id AND va.attname = ba.attname
                         AND va.attnum > 0 AND NOT va.attisdropped
    JOIN (
      SELECT i.indrelid, a3.attname
      FROM pg_index i
      JOIN pg_attribute a3 ON a3.attrelid = i.indrelid AND a3.attnum = ANY (i.indkey)
      WHERE i.indisprimary
    ) k ON k.indrelid = b.oid AND k.attname = ba.attname
    GROUP BY v.view_id, k.attname
    HAVING count(DISTINCT b.oid) = 1
  ) vpk ON vpk.view_id = c.oid AND vpk.keyname = a.attname
  LEFT JOIN (
    SELECT i.indrelid, a2.attname, true AS is_unique
    FROM pg_index i
    JOIN pg_attribute a2 ON a2.attrelid = i.indrelid AND a2.attnum = ANY (i.indkey)
    WHERE i.indisunique AND NOT i.indisprimary
  ) uq ON uq.indrelid = c.oid AND uq.attname = a.attname
  WHERE n.nspname = ${PG_SCOPE}
    AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
    -- NOT NULL is never true, so CockroachDB's NULL relispartition would
    -- hide every relation here too.
    AND NOT COALESCE(c.relispartition, false)
  ORDER BY c.relname, a.attnum
`;

/*
 * Relation kinds and DML capability, as PostgREST reads them
 * (`SchemaCache.hs:662-700`): `r`/`p` are always writable, `m` never, and a
 * `v`/`f` follows `pg_relation_is_updatable` (bits 4 = UPDATE, 8 = INSERT,
 * 16 = DELETE). `?` is the schema (empty = `current_schema()`).
 *
 * Kept separate from the column query so the common path stays one statement
 * per purpose and views with zero columns still appear.
 */
const PG_RELATIONS_SQL = `
  SELECT c.relname AS "table",
         c.relkind AS "relkind",
         (c.relkind IN ('r', 'p') OR (c.relkind IN ('v', 'f') AND (pg_relation_is_updatable(c.oid::regclass, TRUE) & 8) = 8)) AS "insertable",
         (c.relkind IN ('r', 'p') OR (c.relkind IN ('v', 'f') AND (pg_relation_is_updatable(c.oid::regclass, TRUE) & 4) = 4)) AS "updatable",
         (c.relkind IN ('r', 'p') OR (c.relkind IN ('v', 'f') AND (pg_relation_is_updatable(c.oid::regclass, TRUE) & 16) = 16)) AS "deletable",
         -- A view is auto-updatable when the database rewrites it itself;
         -- an INSTEAD OF trigger makes it "not auto updatable" instead, even
         -- though pg_relation_is_updatable reports the same bits for both
         -- (information_schema.views.is_trigger_updatable)
         (c.relkind IN ('v', 'f') AND NOT EXISTS (
           SELECT 1 FROM pg_trigger t WHERE t.tgrelid = c.oid AND NOT t.tgisinternal)) AS "auto_updatable"
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = ${PG_SCOPE}
    AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
    -- NOT NULL is never true, so CockroachDB's NULL relispartition would
    -- hide every relation here too.
    AND NOT COALESCE(c.relispartition, false)
  ORDER BY c.relname
`;

/*
 * The base type of every domain, resolved recursively. PostgREST asks the same
 * question in `baseTypesCte` (`Catalog/Query.hs:18-58`): on PostgreSQL 17+ with
 * `pg_basetype()`, below that with a `WITH RECURSIVE` walk of `typbasetype`.
 * `format_type` is used so the names read like `dataType` does (`text`,
 * `tsvector`, `character varying(10)`).
 */
const PG_BASE_TYPES_SQL = `
  WITH RECURSIVE domains AS (
    SELECT t.oid,
           t.typbasetype,
           format_type(COALESCE(NULLIF(t.typbasetype, 0), t.oid), NULL) AS base_type
    FROM pg_type t
    WHERE t.typtype = 'd'
    UNION
    SELECT d.oid,
           b.typbasetype,
           format_type(COALESCE(NULLIF(b.typbasetype, 0), b.oid), NULL) AS base_type
    FROM domains d
    JOIN pg_type b ON b.oid = d.typbasetype
    WHERE d.typbasetype <> 0
  )
  SELECT format_type(d.oid, NULL) AS "name",
         d.base_type AS "baseType"
  FROM domains d
  WHERE d.typbasetype = 0
`;

/**
 * The `pg_type` of every column (PostgreSQL family): the declared type name
 * without modifiers (`format`) and, for an enum, its labels (`enum`). It is the
 * OpenAPI document's `format` / `enum` (`Response/OpenAPI.hs` `makeProperty`);
 * kept apart from the column query so that an engine without `pg_enum` still
 * introspects.
 */
const PG_TYPE_INFO_SQL = `
  SELECT c.relname AS "table",
         a.attname AS "name",
         CASE
           WHEN format_type(a.atttypid, NULL) = 'character(1)' THEN 'character'
           ELSE format_type(a.atttypid, NULL)
         END AS "format",
         CASE WHEN t.typtype = 'e' THEN array_agg(e.enumlabel ORDER BY e.enumsortorder) END AS "labels"
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
  JOIN pg_type t ON t.oid = a.atttypid
  LEFT JOIN pg_enum e ON e.enumtypid = t.oid
  WHERE n.nspname = ${PG_SCOPE}
    AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
    AND NOT COALESCE(c.relispartition, false)
  GROUP BY c.relname, a.attname, a.attnum, a.atttypid, t.typtype
  ORDER BY c.relname, a.attnum
`;

/**
 * A `text[]` result as the strings it holds. The driver parses an array whose
 * element type it knows; a driver that does not hands back PostgreSQL's literal
 * (`{foo,bar}`), which is parsed here.
 */
function arrayLabels(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(String);
  if (typeof value !== 'string' || !value.startsWith('{')) return [];
  const inner = value.slice(1, value.endsWith('}') ? -1 : undefined);
  return inner === '' ? [] : inner.split(',').map((label) => label.replace(/^"|"$/g, ''));
}

function pgKind(relkind: unknown): RelationKind {
  switch (String(relkind)) {
    case 'v':
      return 'view';
    case 'm':
      return 'materialized view';
    case 'f':
      return 'foreign table';
    default:
      return 'table';
  }
}

/*
 * One row per column of the key: a composite foreign key has a column pair per
 * position, not only the first one. The arrays are expanded with ordinality so
 * that the position (`k.ord`) pairs `conkey` with `confkey` and the attribute
 * lookups match exactly one row each (`allM2OandO2ORels` of `SchemaCache.hs`
 * pairs them the same way). The rows are ordered by that position rather than
 * by `sa.attnum`, which is where the column happens to sit in the table: on
 * `test.b` (`c2, c1`) a key declared `(c1, c2)` has `attnum` 2 before 1, and
 * sorting by it would pair every column with the wrong partner.
 *
 * The order becomes observable only once an embed joins on every pair; today
 * `read.ts` joins on `sourceColumn`/`targetColumn` alone, so a composite key
 * still matches on its first pair (see `s12-handoff.md`).
 *
 * Like PostgREST (`allM2OandO2ORels`, `traint.conparentid = 0`): a constraint
 * cloned onto a partition is not a relationship of its own. The clone lives on
 * a partition child, which the schema cache leaves out
 * (`AND not c.relispartition`), and a cloned constraint on the partitioned
 * parent points at a partition child; either would add a second relation
 * between the same two tables and make every embed between them ambiguous with
 * `PGRST201` (`QuerySpec.hs` "partitioned tables embedding").
 */
const PG_FK_SQL = `
  SELECT con.conname AS "name",
         src.relname AS "sourceTable",
         sa.attname AS "sourceColumn",
         dst.relname AS "targetTable",
         da.attname AS "targetColumn"
  FROM pg_constraint con
  JOIN pg_class src ON src.oid = con.conrelid
  JOIN pg_namespace n ON n.oid = src.relnamespace
  JOIN pg_class dst ON dst.oid = con.confrelid
  -- One row per column of the key: a composite foreign key has a column pair
  -- per position, not only the first one.
  JOIN LATERAL unnest(con.conkey) WITH ORDINALITY AS k(scol, ord) ON true
  JOIN pg_attribute sa ON sa.attrelid = con.conrelid AND sa.attnum = k.scol
  JOIN pg_attribute da ON da.attrelid = con.confrelid AND da.attnum = con.confkey[k.ord]
  WHERE con.contype = 'f' AND con.conparentid = 0 AND n.nspname = ${PG_SCOPE}
  ORDER BY n.nspname, src.relname, con.conrelid, con.conname, k.ord
`;

/*
 * The foreign keys of the tables a view reads, for view pairing only.
 *
 * PostgREST reads every key of the exposed schema (`allM2OandO2ORels`) and
 * looks the tables up afterwards, so a view over `private.books` still pairs
 * with the key that stands on `private.books` (`QuerySpec.hs` "detects parent
 * relations when having many views of a private table"). anygrest exposes one
 * schema only and `PG_FK_SQL` reads just that schema, so this is a second read:
 * every OID a view's `targetList` names, then every key of the tables reachable
 * from those by foreign key, so a key between two tables of one private schema
 * comes back whole. The base tables are reached by OID, never by name, so the
 * request role needs no grant on the schema they live in: `pg_rewrite` and
 * `pg_constraint` are world-readable. Nothing is exposed from here: the rows
 * only let a view stand in for its base table, and the caller never registers
 * the hidden tables.
 */
const PG_VIEW_BASE_FK_SQL = `
  WITH RECURSIVE
  views AS (
    SELECT c.oid AS view_id, c.relnamespace AS view_schema_id, r.ev_action AS view_definition
    FROM pg_class c
    JOIN pg_rewrite r ON r.ev_class = c.oid
    WHERE c.relkind IN ('v', 'm')
      AND c.relnamespace = ANY (ARRAY[COALESCE(NULLIF(?, '')::text, current_schema()::text)]::regnamespace[])
  ),
  transform_json AS (
    SELECT view_id, view_schema_id,
      replace(
        replace(
        replace(
        replace(
        replace(
        replace(
        replace(
        regexp_replace(
        replace(
        replace(
        replace(
        replace(
        replace(
        replace(
        replace(
        replace(
        replace(
        replace(
        replace(
          view_definition::text,
        '<>'              , '()'
        ), ','               , ''
        ), '\\{'             , ''
        ), '\\}'             , ''
        ), ' :targetList '   , ',"targetList":'
        ), ' :resno '        , ',"resno":'
        ), ' :resorigtbl '   , ',"resorigtbl":'
        ), ' :resorigcol '   , ',"resorigcol":'
        ), '{'               , '{ :'
        ), '(('              , '{(('
        ), '({'              , '{({'
        ), ' :[^}{,]+'       , ',"":'              , 'g'
        ), ',"":}'           , '}'
        ), ',"":,'           , ','
        ), '{('              , '('
        ), '{,'              , '{'
        ), '('               , '['
        ), ')'               , ']'
        ), ' '               , ','
      )::json AS view_definition
    FROM views
  ),
  target_entries AS (
    SELECT view_id, view_schema_id,
           json_array_elements(view_definition->0->'targetList') AS entry
    FROM transform_json
  ),
  results AS (
    SELECT view_id, view_schema_id,
           (entry->>'resno')::int AS view_column,
           (entry->>'resorigtbl')::oid AS resorigtbl,
           (entry->>'resorigcol')::int AS resorigcol
    FROM target_entries
  ),
  recursion(view_id, view_schema_id, view_column, resorigtbl, resorigcol, is_cycle, path, depth) AS (
    SELECT view_id, view_schema_id, view_column, resorigtbl, resorigcol, false, ARRAY[resorigtbl], 1
    FROM results
    WHERE view_schema_id = ANY (ARRAY[COALESCE(NULLIF(?, '')::text, current_schema()::text)]::regnamespace[])
    UNION ALL
    SELECT view.view_id,
           view.view_schema_id,
           view.view_column,
           tab.resorigtbl,
           tab.resorigcol,
           tab.resorigtbl = ANY (path),
           path || tab.resorigtbl,
           view.depth + 1
    FROM recursion view
    JOIN results tab ON view.resorigtbl = tab.view_id AND view.resorigcol = tab.view_column
    WHERE NOT is_cycle AND view.depth < 8
  ),
  reach_step AS (
    SELECT DISTINCT resorigtbl AS oid FROM recursion
  ),
  reach(oid, depth) AS (
    SELECT oid, 1 FROM reach_step
    UNION
    SELECT tgt.oid, reach.depth + 1
    FROM reach
    JOIN pg_constraint con ON con.conrelid = reach.oid AND con.contype = 'f' AND con.conparentid = 0
    JOIN pg_class tgt ON tgt.oid = con.confrelid
    WHERE reach.depth < 4
  )
  SELECT con.conname AS "name",
         ns.nspname AS "sourceSchema",
         src.relname AS "sourceTable",
         sa.attname AS "sourceColumn",
         nf.nspname AS "targetSchema",
         dst.relname AS "targetTable",
         da.attname AS "targetColumn"
  FROM pg_constraint con
  JOIN pg_class src ON src.oid = con.conrelid
  JOIN pg_namespace ns ON ns.oid = src.relnamespace
  JOIN pg_class dst ON dst.oid = con.confrelid
  JOIN pg_namespace nf ON nf.oid = dst.relnamespace
  JOIN LATERAL unnest(con.conkey) WITH ORDINALITY AS k(scol, ord) ON true
  JOIN pg_attribute sa ON sa.attrelid = con.conrelid AND sa.attnum = k.scol
  JOIN pg_attribute da ON da.attrelid = con.confrelid AND da.attnum = con.confkey[k.ord]
  WHERE con.contype = 'f' AND con.conparentid = 0
    AND con.conrelid IN (SELECT oid FROM reach)
  ORDER BY con.conname, k.ord
`;

/*
 * How a view's columns select the key columns of its base tables, as
 * PostgREST's `allViewsKeyDependencies` (`SchemaCache.hs:800-900`) reads them.
 * The view's `_RETURN` rule is a `pg_node_tree`, which is converted into JSON by
 * a chain of `replace()` calls in SQL -- the ordering of that chain is what makes
 * the conversion work (node-list protection, one `regexp_replace` for the unused
 * fields, then the cleanup passes) and it is copied from upstream verbatim.
 * Only the `targetList` entries are used: `resno` is the view column, and
 * `resorigtbl`/`resorigcol` the key column of the base table it selects.
 */
async function readViewBaseForeignKeys(
  db: Knex,
  schema: string,
  keyDeps: readonly ViewKeyDependency[],
): Promise<ForeignKeyRow[]> {
  if (keyDeps.length === 0) return [];
  let rows: Array<Record<string, unknown>> = [];
  try {
    rows = await queryRows<Record<string, unknown>>(db, PG_VIEW_BASE_FK_SQL, [schema, schema]);
  } catch (e) {
    // Reading the catalogs is a convenience for view pairing only: a failure
    // there never costs the schema cache a relation the key dependencies alone
    // already describe.
    return [];
  }
  return rows.map((row) => ({
    name: String(row.name),
    sourceSchema: String(row.sourceSchema),
    sourceTable: String(row.sourceTable),
    sourceColumn: String(row.sourceColumn),
    targetSchema: String(row.targetSchema),
    targetTable: String(row.targetTable),
    targetColumn: String(row.targetColumn),
  }));
}

/**
 * The bindings of `PG_VIEW_KEY_DEPS_SQL`, in the order its `?` placeholders
 * appear: every search schema (with `''` standing in for "unset") for the view
 * namespaces, then the first of them again for the recursion seed.
 */
const pgViewKeyDepsBindings = (searchSchemas: readonly string[]): string[] => {
  const schemas = searchSchemas.length > 0 ? searchSchemas : [''];
  return [...schemas, schemas[0]!];
};

/**
 * The schema names are bound, never written into the text: a configured schema
 * may hold a quote or any other PostgreSQL identifier character. The
 * placeholders appear in a fixed order (each search schema once for the view
 * namespaces, then the first schema for the recursion seed), and
 * `pgViewKeyDepsBindings` produces them in that same order. `queryRows` runs
 * the statement with `db.raw`, whose placeholders are not rewritten.
 */
const PG_VIEW_KEY_DEPS_SQL = (searchSchemas: readonly string[]): string => {
  const schemas = searchSchemas.length > 0 ? searchSchemas : [''];
  const viewNamespaces = `ARRAY[${schemas.map(() => `COALESCE(NULLIF(?::text, ''), current_schema())`).join(', ')}]::regnamespace[]`;
  const recursionNamespaces = `ARRAY[COALESCE(NULLIF(?::text, ''), current_schema())]::regnamespace[]`;
  return `
  WITH RECURSIVE
  pks_fks AS (
    SELECT contype::text AS contype,
           conname,
           array_length(conkey, 1) AS ncol,
           conrelid AS resorigtbl,
           col AS resorigcol,
           ord
    FROM pg_constraint
    LEFT JOIN LATERAL unnest(conkey) WITH ORDINALITY AS _(col, ord) ON true
    WHERE contype IN ('p', 'f')
    UNION
    SELECT concat(contype, '_ref') AS contype,
           conname,
           array_length(confkey, 1) AS ncol,
           confrelid,
           col,
           ord
    FROM pg_constraint
    LEFT JOIN LATERAL unnest(confkey) WITH ORDINALITY AS _(col, ord) ON true
    WHERE contype = 'f'
  ),
  views AS (
    SELECT c.oid          AS view_id,
           c.relnamespace AS view_schema_id,
           n.nspname      AS view_schema,
           c.relname      AS view_name,
           r.ev_action    AS view_definition
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_rewrite r ON r.ev_class = c.oid
    WHERE c.relkind IN ('v', 'm')
      AND c.relnamespace = ANY (${viewNamespaces})
  ),
  transform_json AS (
    SELECT
      view_id, view_schema_id, view_schema, view_name,
      replace(
        replace(
        replace(
        replace(
        replace(
        replace(
        replace(
        regexp_replace(
        replace(
        replace(
        replace(
        replace(
        replace(
        replace(
        replace(
        replace(
        replace(
        replace(
        replace(
          view_definition::text,
        '<>'              , '()'
        ), ','               , ''
        ), '\\{'             , ''
        ), '\\}'             , ''
        ), ' :targetList '   , ',"targetList":'
        ), ' :resno '        , ',"resno":'
        ), ' :resorigtbl '   , ',"resorigtbl":'
        ), ' :resorigcol '   , ',"resorigcol":'
        ), '{'               , '{ :'
        ), '(('              , '{(('
        ), '({'              , '{({'
        ), ' :[^}{,]+'       , ',"":'              , 'g'
        ), ',"":}'           , '}'
        ), ',"":,'           , ','
        ), '{('              , '('
        ), '{,'              , '{'
        ), '('               , '['
        ), ')'               , ']'
        ), ' '               , ','
      )::json AS view_definition
    FROM views
  ),
  target_entries AS (
    SELECT view_id, view_schema_id, view_schema, view_name,
           json_array_elements(view_definition->0->'targetList') AS entry
    FROM transform_json
  ),
  results AS (
    SELECT view_id, view_schema_id, view_schema, view_name,
           (entry->>'resno')::int AS view_column,
           (entry->>'resorigtbl')::oid AS resorigtbl,
           (entry->>'resorigcol')::int AS resorigcol
    FROM target_entries
  ),
  recursion(view_id, view_schema_id, view_schema, view_name, view_column, resorigtbl, resorigcol, is_cycle, path) AS (
    SELECT r.*, false, ARRAY[resorigtbl]
    FROM results r
    WHERE view_schema_id = ANY (${recursionNamespaces})
    UNION ALL
    SELECT view.view_id,
           view.view_schema_id,
           view.view_schema,
           view.view_name,
           view.view_column,
           tab.resorigtbl,
           tab.resorigcol,
           tab.resorigtbl = ANY (path),
           path || tab.resorigtbl
    FROM recursion view
    JOIN results tab ON view.resorigtbl = tab.view_id AND view.resorigcol = tab.view_column
    WHERE NOT is_cycle
  ),
  repeated_references AS (
    SELECT view_id, view_schema, view_name, resorigtbl, resorigcol,
           array_agg(attname) AS view_columns
    FROM recursion
    JOIN pg_attribute vcol ON vcol.attrelid = view_id AND vcol.attnum = view_column
    GROUP BY view_id, view_schema, view_name, resorigtbl, resorigcol
  )
  SELECT
    sch.nspname AS "table_schema",
    tbl.relname AS "table_name",
    rep.view_schema AS "view_schema",
    rep.view_name AS "view_name",
    pks_fks.conname AS "constraint_name",
    pks_fks.contype AS "constraint_type",
    array_agg(ROW(col.attname, view_columns) ORDER BY pks_fks.ord) AS "column_dependencies"
  FROM repeated_references rep
  JOIN pks_fks USING (resorigtbl, resorigcol)
  JOIN pg_class tbl ON tbl.oid = rep.resorigtbl
  JOIN pg_attribute col ON col.attrelid = tbl.oid AND col.attnum = rep.resorigcol
  JOIN pg_namespace sch ON sch.oid = tbl.relnamespace
  GROUP BY sch.nspname, tbl.relname, rep.view_schema, rep.view_name, pks_fks.conname, pks_fks.contype, pks_fks.ncol
  HAVING ncol = array_length(array_agg(ROW(col.attname, view_columns) ORDER BY pks_fks.ord), 1)
  ORDER BY sch.nspname, tbl.relname, rep.view_schema, rep.view_name, pks_fks.conname, pks_fks.contype
`;
};

/** A row of the view key dependency query, as `<relation>.<key column>` dependencies. */
function viewKeyDepRow(row: {
  table_schema: string;
  table_name: string;
  view_schema: string;
  view_name: string;
  constraint_name: string;
  constraint_type: string;
  column_dependencies: unknown;
}): ViewKeyDependency {
  return {
    baseSchema: String(row.table_schema),
    baseTable: String(row.table_name),
    viewTable: String(row.view_name),
    constraint: String(row.constraint_name),
    type: String(row.constraint_type) === 'p' ? 'p' : String(row.constraint_type) === 'f' ? 'f' : 'f_ref',
    columns: decodeColumnDependencies(row.column_dependencies),
  };
}

/**
 * The elements of a composite array literal (`{"(a,b)","(c,d)"}`).
 *
 * A separator only breaks an element at the outermost level: the literal is an
 * array, each element of it a composite row, and each field of that row either
 * bare or a text array of its own (`{"(t1_id,\"{t1_id1,t1_id2}\")"}`), so
 * braces, parentheses and double quotes all move the depth. A backslash escapes
 * the character after it and is kept, for the field parser below.
 */
function splitCompositeArray(text: string): string[] {
  const trimmed = text.trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return [];
  const body = trimmed.slice(1, -1).trim();
  if (body === '') return [];
  const entries: string[] = [];
  let current = '';
  let depth = 0;
  let quoted = false;
  for (let index = 0; index < body.length; index += 1) {
    const char = body[index]!;
    if (quoted) {
      current += char;
      if (char === '\\' && index + 1 < body.length) {
        current += body[index + 1]!;
        index += 1;
      } else if (char === '"') {
        quoted = false;
      }
      continue;
    }
    if (char === '"') {
      quoted = true;
      current += char;
      continue;
    }
    if (char === '(' || char === '{' || char === '[') depth += 1;
    if (char === ')' || char === '}' || char === ']') depth -= 1;
    // A separator breaks an element only at the outermost level.
    if (depth === 0 && char === ',') {
      entries.push(current);
      current = '';
      continue;
    }
    current += char;
  }
  if (current !== '') entries.push(current);
  return entries;
}

/** The (column, view columns) pairs of one row of `array_agg(ROW(...))`. */
export function decodeColumnDependencies(value: unknown): Array<{ column: string; viewColumns: string[] }> {
  const rows = Array.isArray(value) ? value.map((entry) => String(entry)) : splitCompositeArray(String(value ?? ''));
  return rows.map((entry) => {
    let inner = entry.trim();
    // The whole element may be quoted (`"(id,{id})"`), with its quotes escaped.
    if (inner.startsWith('"') && inner.endsWith('"') && inner.length >= 2) {
      inner = inner.slice(1, -1).replace(/\\"/g, '"');
    }
    inner = inner.replace(/^\(/, '').replace(/\)$/, '');
    const separator = inner.indexOf(',');
    if (separator < 0) return { column: inner.trim(), viewColumns: [] };
    return { column: inner.slice(0, separator).trim(), viewColumns: parseTextArray(inner.slice(separator + 1)) };
  });
}

/**
 * The elements of a single-level text array (`{id}`, `{"A","b"}`).
 *
 * A field of the composite row is written bare when it has nothing to escape
 * and double-quoted otherwise, and an array literal always falls in the second
 * group (`{"(t1_id,\"{t1_id1,t1_id2}\")"}`), so the quotes come off before
 * the braces are read -- otherwise the whole literal is one element.
 */
function parseTextArray(text: string): string[] {
  // The field parser keeps the escapes of the composite literal, so a quoted
  // field arrives as \"{a,b}\"; stripping both leaves the bare array.
  let trimmed = text.trim().split('\\"').join('"');
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    trimmed = trimmed.slice(1, -1);
  }
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return trimmed === '' ? [] : [trimmed];
  const body = trimmed.slice(1, -1);
  if (body.trim() === '') return [];
  const elements: string[] = [];
  let current = '';
  let quoted = false;
  for (let index = 0; index < body.length; index += 1) {
    const char = body[index]!;
    if (char === '"') {
      // Inside quotes the only special sequence is a doubled quote.
      if (quoted && body[index + 1] === '"') {
        current += '"';
        index += 1;
        continue;
      }
      quoted = !quoted;
      continue;
    }
    // Padding outside quotes (`{a, b}`) is not part of a name.
    if (!quoted && char === ' ' && current === '') continue;
    // A comma outside quotes separates the elements (`{a,b}`).
    if (!quoted && char === ',') {
      if (current !== '') elements.push(current);
      current = '';
      continue;
    }
    current += char;
  }
  if (current !== '') elements.push(current);
  return elements;
}

/*
 * The data representations: an `IMPLICIT` cast function between a domain and
 * `json` or `text` (`Catalog/Query.hs` `dataRepresentations`). PostgREST reads
 * them as `castsourcetype -> casttargettype -> castfunc` and consults them for
 * three things: rendering a selected column (`<domain> -> json`), parsing a
 * filter value (`text -> <domain>`) and accepting a JSON body value
 * (`json -> <domain>`, see `Plan.hs` `withOutputFormat` / `withTextParse` /
 * `withJsonParse`). A plain type's `text` cast is its input function and is
 * never listed here.
 *
 * Only an `IMPLICIT` cast is a representation (`c.castcontext = 'i'`), and the
 * function must be executable by the login: a domain whose parser the role
 * cannot call is not usable as a filter.
 */
const PG_DATA_REPRESENTATIONS_SQL = `
  SELECT c.castsource::regtype::text AS "sourceType",
         c.casttarget::regtype::text AS "targetType",
         c.castfunc::regprocedure::text AS "castFunction"
  FROM pg_catalog.pg_cast c
  JOIN pg_catalog.pg_type src_t ON c.castsource = src_t.oid
  JOIN pg_catalog.pg_type dst_t ON c.casttarget = dst_t.oid
  WHERE c.castcontext = 'i'
    AND c.castmethod = 'f'
    AND has_function_privilege(c.castfunc, 'execute')
    AND (
      (src_t.typtype = 'd' AND c.casttarget IN ('json'::regtype, 'text'::regtype))
      OR (dst_t.typtype = 'd' AND c.castsource IN ('json'::regtype, 'text'::regtype))
    )
  ORDER BY 1, 2, 3
`;
/*
 * The media handlers: the aggregates whose state type is a domain named after
 * a media type (`mediaHandlers`, `SchemaCache.hs:996-1080`). The first arm is
 * an aggregate over a relation's row type (or `anyelement`), the second a plain
 * function over a scalar type, which is what a routine returning the domain
 * as itself is rendered with — the aggregated scalar call `f(sum(_t))`.
 *
 * The state type is decoded from the domain name, with the `*` + `/` + `*`
 * domain (PostgREST's wildcard) rendered as `application/octet-stream` the way
 * the upstream SQL resolves it, and `application/geo+json` as the builtin
 * GeoJSON handler (`initialMediaHandlers`, `SchemaCache.hs:1020-1028`).
 *
 * The schema is bound (`?`), not written into the text: a configured schema
 * may hold a quote or any other PostgreSQL identifier character. `queryRows`
 * runs the statement with `db.raw`, whose placeholders are not rewritten.
 */
const PG_MEDIA_HANDLERS_SQL = `
  WITH schema_oids AS (
    SELECT oid FROM pg_namespace WHERE nspname = ?
  ),
  all_relations AS (
    SELECT reltype
    FROM pg_class
    WHERE relkind IN ('v','r','m','f','p') AND relnamespace IN (SELECT oid FROM schema_oids)
    UNION
    SELECT oid
    FROM pg_type
    WHERE typname = 'anyelement'
  ),
  media_types AS MATERIALIZED (
    SELECT t.oid,
           lower(t.typname) AS typname,
           CASE t.typname
             WHEN '*/*' THEN 'application/octet-stream'
             ELSE t.typname
           END AS resolved_media_type,
           -- A handler over a jsonb domain answers the jsonb binary
           -- representation, whose version byte PostgREST writes as the body's
           -- first byte.
           (b.typname = 'jsonb') AS jsonb_body
    FROM pg_type t
    JOIN pg_type b ON t.typbasetype = b.oid
    WHERE t.typbasetype <> 0
      AND (t.typname ~* '^[A-Za-z0-9.-]+/[A-Za-z0-9.+-]+$' OR t.typname = '*/*')
  )
  SELECT
    proc_schema.nspname AS "handlerSchema",
    proc.proname AS "handlerName",
    NULL::text AS "returnType",
    arg_name.typname::text AS "targetName",
    (arg_name.typname = 'anyelement') AS "anyElement",
    media_types.typname AS "media",
    media_types.resolved_media_type AS "resolvedMedia",
    media_types.jsonb_body AS "jsonbBody",
    false AS "scalarFunction"
  FROM media_types
    JOIN pg_proc proc ON proc.prorettype = media_types.oid
    JOIN pg_namespace proc_schema ON proc_schema.oid = proc.pronamespace
    JOIN pg_aggregate agg ON agg.aggfnoid = proc.oid
    JOIN pg_type arg_name ON arg_name.oid = proc.proargtypes[0]
  WHERE proc.pronamespace IN (SELECT oid FROM schema_oids)
    AND proc.pronargs = 1
    AND arg_name.oid IN (SELECT reltype FROM all_relations)
  UNION ALL
  SELECT
    pro_sch.nspname AS "handlerSchema",
    proname AS "handlerName",
    mtype.typname::text AS "returnType",
    mtype.typname::text AS "targetName",
    false AS "anyElement",
    mtype.typname AS "media",
    mtype.resolved_media_type AS "resolvedMedia",
    mtype.jsonb_body AS "jsonbBody",
    true AS "scalarFunction"
  FROM pg_proc proc
    JOIN pg_namespace pro_sch ON pro_sch.oid = proc.pronamespace
    JOIN media_types mtype ON proc.prorettype = mtype.oid
  WHERE proc.pronamespace IN (SELECT oid FROM schema_oids)
    AND NOT proretset
    AND prokind = 'f'
`;

/**
 * The handlers every schema has before its own are read (`initialMediaHandlers`,
 * `SchemaCache.hs:1005-1015`): JSON in its object and array shapes, CSV and
 * GeoJSON, all keyed on `anyelement` so any relation or routine reaches them.
 * A custom handler of the same media type overrides one of these.
 */
const INITIAL_MEDIA_HANDLERS: readonly MediaHandlerMeta[] = [
  { target: { anyElement: true }, media: 'application/json', handler: { kind: 'json' }, initial: true },
  // `(RelAnyElement, MTAny) → (BuiltinOvAggJson, MTApplicationJSON)`
  // (`SchemaCache.hs:1005-1012`): the wildcard resolves to JSON, not the
  // generic byte stream a `*` + `/` + `*` domain of a schema aggregate resolves
  // to, so its handler is the builtin one.
  { target: { anyElement: true }, media: 'application/octet-stream', handler: { kind: 'json' }, wildcard: true, initial: true },
  { target: { anyElement: true }, media: 'text/csv', handler: { kind: 'csv' }, initial: true },
  { target: { anyElement: true }, media: 'application/geo+json', handler: { kind: 'geojson' }, initial: true },
];

/**
 * `HM.union mHdlers initialMediaHandlers` (`SchemaCache.hs:152`): the initial
 * handlers first, so a custom handler for the same `(target, media)` key wins.
 */
function mergeMediaHandlers(
  initial: readonly MediaHandlerMeta[],
  custom: readonly MediaHandlerMeta[],
): MediaHandlerMeta[] {
  const keyed = new Map<string, MediaHandlerMeta>();
  const add = (handler: MediaHandlerMeta): void => {
    const target =
      handler.wildcard === true && handler.function !== undefined
        ? `w:${handler.function}`
        : handler.target.relation !== undefined
          ? `r:${handler.target.relation}`
          : handler.target.type !== undefined
            ? `t:${handler.target.type}`
            : '*';
    keyed.set(`${target} ${handler.media}`, handler);
  };
  // `HM.union` is left-biased, so the custom handlers go in last and replace
  // the initial one of the same key.
  for (const handler of initial) add(handler);
  for (const handler of custom) add(handler);
  return [...keyed.values()];
}

/** One row of {@link PG_MEDIA_HANDLERS_SQL} as a handler the negotiator can use. */
function mediaHandlerOf(row: Record<string, unknown>): MediaHandlerMeta {
  const media = String(row.media);
  const resolved = String(row.resolvedMedia);
  // Every row of `PG_MEDIA_HANDLERS_SQL` comes from a real aggregate, so it is
  // always the custom one: the builtin renderings are the
  // `INITIAL_MEDIA_HANDLERS` entries, which have no catalogue row.
  const handler: LegacyHandler = {
    kind: 'aggregate',
    schema: String(row.handlerSchema),
    name: String(row.handlerName),
  };
  const targetName = String(row.targetName);
  const target: MediaHandlerMeta['target'] =
    row.anyElement === true
      ? { anyElement: true }
      : row.scalarFunction === true
        ? { type: String(row.returnType) }
        : // A relation's `reltype` carries the table's name, as `reltype::regtype` spells it.
          { relation: targetName };
  return {
    target,
    media,
    handler,
    ...(media === '*/*' ? { wildcard: true as const } : {}),
    ...(row.jsonbBody === true ? { jsonbBody: true as const } : {}),
    ...(row.scalarFunction === true
      ? { scalarFunction: true, function: String(row.handlerName) }
      : {}),
  };
}

async function readPostgresSchema(
  db: Knex,
  options: { cockroach?: boolean; schema?: string } = {},
): Promise<RawSchema> {
  const schema = options.schema ?? '';
  const columnRows = await queryRows<ColumnInfoRow>(db, PG_COLUMNS_SQL, [schema]);
  const fkRows = await queryRows<ForeignKeyRow>(db, PG_FK_SQL, [schema]);
  // CockroachDB lacks `pg_relation_is_updatable`; its views are treated as
  // writable (the server decides), which is also PostgREST's behaviour there.
  const relations = new Map<string, RawRelation>();
  if (!options.cockroach) {
    const relationRows = await queryRows<{ table: string; relkind: string } & Record<string, unknown>>(db, PG_RELATIONS_SQL, [
      schema,
    ]);
    for (const row of relationRows) {
      const kind = pgKind(row.relkind);
      const capabilities = relationCapabilities({
        name: String(row.table),
        kind,
        insertable: row.insertable,
        updatable: row.updatable,
        deletable: row.deletable,
        autoUpdatable: row.auto_updatable,
      });
      // Every relation is kept, tables included: a table with no columns has
      // no row in the column query, and it is only reachable through here.
      relations.set(String(row.table), capabilities);
    }
  }
  // The representations are keyed by the column's declared (nominal) type, one
  // row per (source, target) pair: a domain with both a `text` parser and a
  // `json` formatter contributes two.
  const representations = new Map<string, DataRepresentation>();
  for (const row of await queryRows<Record<string, unknown>>(db, PG_DATA_REPRESENTATIONS_SQL)) {
    // `regprocedure` renders `schema.name(argtype)`; the call site needs the
    // bare, schema-qualified name.
    const castFunction = String(row.castFunction);
    const representation = {
      sourceType: String(row.sourceType),
      targetType: String(row.targetType),
      castFunction,
      castProcedure: castFunction.replace(/\(.*\)$/, ''),
    };
    representations.set(`${representation.sourceType} ${representation.targetType}`.toLowerCase(), representation);
  }
  // The domain -> base type map, consulted for `ColumnMeta.baseType`
  // (`baseTypesCte` in PostgREST, `Catalog/Query.hs:18`).
  const baseTypeRows = await queryRows<{ name: string; baseType: string }>(db, PG_BASE_TYPES_SQL);
  const baseTypes = new Map(baseTypeRows.map((row) => [String(row.name), String(row.baseType)] as const));
  const computedColumns = await readComputedColumns(db, schema, options.cockroach === true);
  // CockroachDB does not implement the catalog reads this needs, so a view keeps
  // the primary key the column query already resolves for it.
  const viewSearch = viewSearchSchemas(options);
  const viewKeyDeps = options.cockroach
    ? []
    : (
        await queryRows<Parameters<typeof viewKeyDepRow>[0]>(
          db,
          PG_VIEW_KEY_DEPS_SQL(viewSearch),
          pgViewKeyDepsBindings(viewSearch),
        )
      ).map(viewKeyDepRow);
  // The keys of the tables those views read, which may live in a schema this
  // server does not expose: they are read only so a view can stand in for its
  // base table, never registered as relations of the hidden table.
  const viewBaseForeignKeys = options.cockroach ? [] : await readViewBaseForeignKeys(db, schema, viewKeyDeps);
  // A routine returning a domain over a relation's row type is read as that
  // relation (`readCallEmbeds`), so the domain has to name it.
  const returnedRelations = options.cockroach ? new Map<string, string>() : await readReturnedRelations(db, functionSchemas(options));
  const computedRelations = options.cockroach
    ? new Map<string, ComputedRelationMeta[]>()
    : await readComputedRelations(db, functionSchemas(options));
    // CockroachDB does not implement every `pg_aggregate` column this reads; a
  // failed read there leaves the builtin handlers alone, not the whole cache.
  let mediaHandlers: MediaHandlerMeta[] = [...INITIAL_MEDIA_HANDLERS];
  try {
    // A custom handler replaces the initial one of its media type.
    mediaHandlers = mergeMediaHandlers(
      INITIAL_MEDIA_HANDLERS,
      (await queryRows<Record<string, unknown>>(db, PG_MEDIA_HANDLERS_SQL, [schema])).map(mediaHandlerOf),
    );
  } catch (error) {
    if (!options.cockroach) throw error;
  }
  const rawSchema = buildRawSchema(
    columnRows.map((row) => ({ ...row, ...normalizeBooleans(row) })),
    fkRows,
    relations,
    representations,
    baseTypes,
    computedColumns,
    mediaHandlers,
    computedRelations,
    viewKeyDeps,
    viewBaseForeignKeys,
    returnedRelations,
  );
  // The OpenAPI `format` / `enum` of each column (`pg_type`); a failure here
  // (an engine without `pg_enum`, privileges) only costs the document, never
  // introspection.
  try {
    for (const row of await queryRows<{ table: string; name: string; format: string; labels: string[] | null }>(db, PG_TYPE_INFO_SQL, [
      schema,
    ])) {
      const column = rawSchema.columns.get(String(row.table))?.find((c) => c.name === String(row.name));
      if (!column) continue;
      column.formatType = String(row.format);
      const labels = arrayLabels(row.labels);
      if (labels.length > 0) column.enumLabels = labels;
    }
  } catch {
    // Keep the columns as they are.
  }
  return rawSchema;
}

/*
 * Computed relationships (`SchemaCache.hs:760-793` `computedRels`): a function
 * of the exposed schema taking one relation's row type and returning another's.
 * `SETOF` or `ROWS 1` makes it a one-to-many, anything else is read as a single
 * row (`single_row` upstream). `?` is the array of schemas the server searches
 * (`functionSchemas`), an empty one meaning `current_schema()`.
 */
const PG_COMPUTED_RELATIONS_SQL = `
  SELECT
    n.nspname || '.' || p.proname AS "function",
    n.nspname AS "functionSchema",
    arg_ns.nspname AS "sourceSchema",
    arg.relname AS "sourceTable",
    ret_ns.nspname AS "targetSchema",
    ret.relname AS "targetTable",
    (NOT p.proretset OR p.prorows = 1) AS "single",
    /* An overloaded name needs its argument type written out for Postgres to
       pick the right function (SchemaCache.hs:730, fig renders the cast). */
    p.oid IN (
      SELECT q.oid FROM pg_proc q
      WHERE q.proname = p.proname AND q.pronamespace = p.pronamespace AND q.prokind = 'f'
      OFFSET 1
    ) AS "overloaded"
  FROM pg_proc p
  JOIN pg_namespace n ON n.oid = p.pronamespace
  JOIN pg_type arg_name ON arg_name.oid = p.proargtypes[0]
  JOIN pg_class arg ON arg.oid = arg_name.typrelid
  JOIN pg_namespace arg_ns ON arg_ns.oid = arg.relnamespace
  JOIN pg_type ret_name ON ret_name.oid = p.prorettype
  JOIN pg_class ret ON ret.oid = ret_name.typrelid
  JOIN pg_namespace ret_ns ON ret_ns.oid = ret.relnamespace
  WHERE n.nspname IN (SELECT unnest(COALESCE(NULLIF(?::text[], '{}'), ARRAY[current_schema()])))
    AND p.pronargs = 1
    AND p.prokind = 'f'
    AND arg.relkind IN ('r', 'v', 'm', 'f', 'p')
    AND ret.relkind IN ('r', 'v', 'm', 'f', 'p')
  ORDER BY p.proname, p.oid
`;

/**
 * The relation a routine's return type names, when that type is a domain over
 * a relation's row type: `getproject_domain` returns `test.projects_domain`, so
 * the call is read as the rows of `projects` (`returnTable`). The base type is
 * read directly: a domain of a relation's row type has no `pg_class` entry of
 * its own, only its base does.
 */
const PG_RETURNED_RELATIONS_SQL = `
  SELECT format_type(t.oid, NULL) AS "domain", c.relname AS "relation"
  FROM pg_type t
  JOIN pg_proc p ON p.prorettype = t.oid
  JOIN pg_namespace n ON n.oid = p.pronamespace
  JOIN pg_type b ON b.oid = t.typbasetype
  JOIN pg_class c ON c.oid = b.typrelid
  JOIN pg_namespace bn ON bn.oid = c.relnamespace
  WHERE n.nspname IN (SELECT unnest(?::text[]))
    AND bn.nspname = ANY(?::text[])
    AND p.prokind = 'f'
    AND t.typtype = 'd'
  UNION ALL
  SELECT t.typname AS "domain", c.relname AS "relation"
  FROM pg_type t
  JOIN pg_proc p ON p.prorettype = t.oid
  JOIN pg_namespace n ON n.oid = p.pronamespace
  JOIN pg_class c ON c.oid = t.typrelid
  JOIN pg_namespace bn ON bn.oid = c.relnamespace
  WHERE n.nspname IN (SELECT unnest(?::text[]))
    AND bn.nspname = ANY(?::text[])
    AND p.prokind = 'f'
    AND t.typtype = 'c'
`;

async function readReturnedRelations(db: Knex, schemas: readonly string[]): Promise<Map<string, string>> {
  const scope = schemas.length > 0 ? schemas : [''];
  try {
    const rows = await queryRows<Record<string, unknown>>(db, PG_RETURNED_RELATIONS_SQL, [
      [...scope],
      [...scope],
      [...scope],
      [...scope],
    ]);
    // Keyed by every spelling of the type a request can name: the routine's
    // own name and its (possibly quoted) return type both look the relation up
    // (`Plan.hs:600-608` reduces a `RETURNS <relation>` to the relation).
    const map = new Map<string, string>();
    for (const row of rows) {
      const relation = String(row.relation);
      const domain = String(row.domain);
      map.set(domain, relation);
      const short = domain.includes('.') ? domain.slice(domain.lastIndexOf('.') + 1) : domain;
      if (!map.has(short)) map.set(short, relation);
    }
    return map;
  } catch {
    return new Map();
  }
}

async function readComputedRelations(db: Knex, schemas: readonly string[]): Promise<Map<string, ComputedRelationMeta[]>> {
  const computed = new Map<string, ComputedRelationMeta[]>();
  // A function is callable from every schema the server searches
  // (`db-schemas` then `db-extra-search-path`), so its computed relationship is
  // reached from a request served out of the first of them.
  const scope = schemas.length > 0 ? schemas : [''];
  const rows = await queryRows<Record<string, unknown>>(db, PG_COMPUTED_RELATIONS_SQL, [[...scope]]);
  for (const row of rows) {
    const relation: ComputedRelationMeta = {
      function: String(row.function),
      functionSchema: String(row.functionSchema ?? schemas[0] ?? ''),
      sourceTable: String(row.sourceTable),
      sourceSchema: String(row.sourceSchema ?? schemas[0] ?? ''),
      targetTable: String(row.targetTable),
      targetSchema: String(row.targetSchema ?? schemas[0] ?? ''),
      single: row.single === true || row.single === 't' || row.single === 1,
      overloaded: row.overloaded === true || row.overloaded === 't' || row.overloaded === 1,
    };
    const list = computed.get(relation.sourceTable) ?? [];
    list.push(relation);
    computed.set(relation.sourceTable, list);
  }
  return computed;
}

/*
 * Computed columns: a function of the exposed schema whose single argument is
 * a table's row type and whose result is one scalar, selected as
 * `"<function>"("table")`.
 *
 * PostgREST's own `pg_proc` query (`SchemaCache.hs:752-795`) is the computed
 * *relationship* one (row type in, row type out). The computed-column rule is
 * the one PostgREST documents and `QuerySpec.hs` exercises: no `SETOF`, not
 * `VOLATILE` (those are the same functions `/rpc` serves with `POST`,
 * `Routines.hs:109-130`), a scalar return type, and no ordinary column of the
 * relation of the same name. An `OUT`/`INOUT` parameter also makes the result
 * composite (`SchemaCache.hs:409-411`), so it is excluded the same way.
 *
 * `?` is the schema (empty = `current_schema()`).
 */
const PG_COMPUTED_COLUMNS_SQL = `
  SELECT c.relname AS "table",
         p.proname AS "functionName",
         format_type(p.prorettype, NULL) AS "returnType",
         -- The planner only resolves a scalar it can evaluate per row: a
         -- subquery cannot appear here (check_srf_call_placement), so a
         -- function selected as a column is not a second form. Volatility is
         -- NOT a criterion: the fixtures' text_search_vector() is VOLATILE and
         -- still selectable ("works with tsvector computed fields"); only the
         -- preparation-time acceptance of a parameter-dependent scalar matters.
         p.proretset AS "setReturning"
  FROM pg_proc p
  JOIN pg_namespace n ON n.oid = p.pronamespace
  JOIN pg_type arg ON arg.oid = p.proargtypes[0]
  JOIN pg_class c ON c.oid = arg.typrelid
  JOIN pg_namespace cn ON cn.oid = c.relnamespace
  WHERE n.nspname = ${PG_SCOPE}
    AND p.pronargs = 1
    AND p.prokind = 'f'
    AND NOT (COALESCE(p.proargmodes::text[], ARRAY[]::text[]) && ARRAY['o', 'b', 't']::text[])
    AND NOT EXISTS (SELECT 1 FROM pg_type WHERE oid = p.prorettype AND typtype IN ('c', 'p'))
    AND NOT EXISTS (
      SELECT 1 FROM pg_attribute a
      WHERE a.attrelid = c.oid AND a.attname = p.proname AND a.attnum > 0 AND NOT a.attisdropped
    )
  ORDER BY c.relname, p.proname
`;

async function readComputedColumns(
  db: Knex,
  schema: string,
  cockroach: boolean,
): Promise<Map<string, ComputedColumnMeta[]>> {
  const computed = new Map<string, ComputedColumnMeta[]>();
  if (cockroach) return computed;
  const rows = await queryRows<{ table: string; functionName: string; returnType: string }>(
    db,
    PG_COMPUTED_COLUMNS_SQL,
    [schema],
  );
  for (const row of rows) {
    const table = String(row.table);
    const list = computed.get(table) ?? [];
    list.push({
      name: String(row.functionName).toLowerCase(),
      functionName: String(row.functionName),
      returnType: String(row.returnType),
      dataType: String(row.returnType),
    });
    computed.set(table, list);
  }
  return computed;
}

// ---------------------------------------------------------------------------
// MySQL / MariaDB
// ---------------------------------------------------------------------------

const MYSQL_COLUMNS_SQL = `
  SELECT c.TABLE_NAME AS \`table\`,
         c.COLUMN_NAME AS \`name\`,
         c.DATA_TYPE AS dataType,
         c.IS_NULLABLE = 'YES' AS \`nullable\`,
         c.COLUMN_DEFAULT AS defaultValue,
         (c.EXTRA LIKE '%auto_increment%' OR c.EXTRA LIKE '%GENERATED%') AS isGenerated,
         (c.COLUMN_KEY = 'PRI') AS isPrimaryKey,
         (c.COLUMN_KEY = 'UNI') AS isUnique
  FROM information_schema.COLUMNS c
  JOIN information_schema.TABLES t
    ON t.TABLE_SCHEMA = c.TABLE_SCHEMA AND t.TABLE_NAME = c.TABLE_NAME AND t.TABLE_TYPE = 'BASE TABLE'
  WHERE c.TABLE_SCHEMA = DATABASE()
  ORDER BY c.TABLE_NAME, c.ORDINAL_POSITION
`;

const MYSQL_FK_SQL = `
  -- Only the constrained columns: the unique-key rows of the same view have a
  -- NULL target and would make the driver return objects instead of strings.
  SELECT k.CONSTRAINT_NAME AS \`name\`,
         k.TABLE_NAME AS sourceTable,
         k.COLUMN_NAME AS sourceColumn,
         k.REFERENCED_TABLE_NAME AS targetTable,
         k.REFERENCED_COLUMN_NAME AS targetColumn
  FROM information_schema.KEY_COLUMN_USAGE k
  JOIN information_schema.TABLES t
    ON t.TABLE_SCHEMA = k.TABLE_SCHEMA AND t.TABLE_NAME = k.TABLE_NAME AND t.TABLE_TYPE = 'BASE TABLE'
  WHERE k.TABLE_SCHEMA = DATABASE()
    AND k.REFERENCED_TABLE_NAME IS NOT NULL
    AND k.REFERENCED_COLUMN_NAME IS NOT NULL
  ORDER BY k.TABLE_NAME, k.CONSTRAINT_NAME, k.ORDINAL_POSITION
`;

/** Views are columns from `information_schema.COLUMNS`, which lists both kinds. */
const MYSQL_COLUMNS_WITH_VIEWS_SQL = `
  SELECT c.TABLE_NAME AS \`table\`,
         c.COLUMN_NAME AS \`name\`,
         c.DATA_TYPE AS dataType,
         c.IS_NULLABLE = 'YES' AS \`nullable\`,
         c.COLUMN_DEFAULT AS defaultValue,
         (c.EXTRA LIKE '%auto_increment%' OR c.EXTRA LIKE '%GENERATED%') AS isGenerated,
         (c.COLUMN_KEY = 'PRI') AS isPrimaryKey,
         (c.COLUMN_KEY = 'UNI') AS isUnique
  FROM information_schema.COLUMNS c
  JOIN information_schema.TABLES t
    ON t.TABLE_SCHEMA = c.TABLE_SCHEMA AND t.TABLE_NAME = c.TABLE_NAME
  WHERE c.TABLE_SCHEMA = DATABASE()
    AND t.TABLE_TYPE IN ('BASE TABLE', 'VIEW')
  ORDER BY c.TABLE_NAME, c.ORDINAL_POSITION
`;

/**
 * MySQL/MariaDB keep identifiers in the case they were written only when the
 * server runs with `lower_case_table_names = 0` (the default on Linux). With
 * `1` or `2` the catalogue folds every name to lower case, which is what the
 * schema cache used to assume unconditionally: `Escap3e;` then answered with
 * the lower-cased name in its SQL and the table was not found.
 */
async function mysqlLowerCasesTables(db: Knex): Promise<boolean> {
  const rows = await queryRows<Record<string, unknown>>(db, 'SELECT @@lower_case_table_names AS lctn');
  const value = Number(rows[0]?.lctn ?? rows[0]?.LCTN ?? 0);
  return value !== 0;
}

/*
 * MySQL keeps a view's SELECT text in `information_schema.VIEWS.VIEW_DEFINITION`
 * (schema-qualified and back-ticked); the keys of its base tables come from
 * `TABLE_CONSTRAINTS` / `KEY_COLUMN_USAGE`. Both are read so a view over a
 * table exposes the table's primary key and foreign keys, as the PostgreSQL
 * reader derives them from `pg_rewrite`.
 */
const MYSQL_VIEW_KEY_DEPS_SQL = `
  SELECT v.TABLE_NAME AS \`viewName\`,
         v.VIEW_DEFINITION AS \`text\`
  FROM information_schema.VIEWS v
  WHERE v.TABLE_SCHEMA = DATABASE()
    AND v.VIEW_DEFINITION IS NOT NULL
  ORDER BY v.TABLE_NAME
`;

const MYSQL_VIEW_KEYS_SQL = `
  SELECT tc.CONSTRAINT_NAME AS \`name\`,
         tc.TABLE_NAME AS \`table\`,
         tc.CONSTRAINT_TYPE AS \`type\`,
         kcu.COLUMN_NAME AS \`column\`
  FROM information_schema.TABLE_CONSTRAINTS tc
  JOIN information_schema.KEY_COLUMN_USAGE kcu
    ON kcu.CONSTRAINT_SCHEMA = tc.CONSTRAINT_SCHEMA
   AND kcu.TABLE_NAME = tc.TABLE_NAME
   AND kcu.CONSTRAINT_NAME = tc.CONSTRAINT_NAME
  JOIN information_schema.TABLES t
    ON t.TABLE_SCHEMA = tc.TABLE_SCHEMA AND t.TABLE_NAME = tc.TABLE_NAME AND t.TABLE_TYPE = 'BASE TABLE'
  WHERE tc.CONSTRAINT_SCHEMA = DATABASE()
    AND tc.CONSTRAINT_TYPE IN ('PRIMARY KEY', 'FOREIGN KEY')
  ORDER BY tc.TABLE_NAME, tc.CONSTRAINT_NAME, kcu.ORDINAL_POSITION
`;

const MYSQL_REF_KEYS_SQL = `
  SELECT kcu.CONSTRAINT_NAME AS \`name\`,
         kcu.REFERENCED_TABLE_NAME AS \`table\`,
         kcu.REFERENCED_COLUMN_NAME AS \`column\`
  FROM information_schema.TABLE_CONSTRAINTS tc
  JOIN information_schema.KEY_COLUMN_USAGE kcu
    ON kcu.CONSTRAINT_SCHEMA = tc.CONSTRAINT_SCHEMA
   AND kcu.TABLE_NAME = tc.TABLE_NAME
   AND kcu.CONSTRAINT_NAME = tc.CONSTRAINT_NAME
  WHERE tc.CONSTRAINT_SCHEMA = DATABASE()
    AND tc.CONSTRAINT_TYPE = 'FOREIGN KEY'
    AND kcu.REFERENCED_TABLE_NAME IS NOT NULL
  ORDER BY kcu.CONSTRAINT_NAME, kcu.ORDINAL_POSITION
`;

async function readMysqlViewKeyDeps(db: Knex, viewSchema: string): Promise<ViewKeyDependency[]> {
  const viewRows = await queryRows<{ viewName: string; text: string | null }>(db, MYSQL_VIEW_KEY_DEPS_SQL);
  if (viewRows.length === 0) return [];
  const keyRows = await queryRows<{ name: string; table: string; type: string; column: string }>(db, MYSQL_VIEW_KEYS_SQL);
  const refRows = await queryRows<{ name: string; table: string; column: string }>(db, MYSQL_REF_KEYS_SQL);
  const keys: ViewKeyConstraint[] = [];
  const grouped = new Map<string, ViewKeyConstraint>();
  for (const row of keyRows) {
    const type = row.type === 'PRIMARY KEY' ? 'p' : row.type === 'FOREIGN KEY' ? 'f' : undefined;
    if (type === undefined) continue;
    const key = `${row.name}\u0000${row.table}\u0000${type}`;
    const existing = grouped.get(key);
    if (existing) existing.columns.push(String(row.column));
    else {
      const entry: ViewKeyConstraint = { name: String(row.name), table: String(row.table), type, columns: [String(row.column)] };
      grouped.set(key, entry);
      keys.push(entry);
    }
  }
  // The referenced columns of each foreign key, in the target key's order.
  const refColumns = new Map<string, { name: string; table: string; columns: string[] }>();
  for (const row of refRows) {
    const key = `${row.name}\u0000${row.table}`;
    const entry = refColumns.get(key) ?? { name: String(row.name), table: String(row.table), columns: [] };
    entry.columns.push(String(row.column));
    refColumns.set(key, entry);
  }
  for (const entry of refColumns.values()) {
    if (entry.columns.length === 0) continue;
    keys.push({ name: entry.name, table: entry.table, type: 'f_ref', columns: entry.columns });
  }
  const views = viewRows.map((row) => ({ name: String(row.viewName), text: String(row.text ?? '') }));
  const schemas = new Map<string, string>();
  for (const key of keys) {
    if (!key.table) continue;
    schemas.set(key.table.toLowerCase(), viewSchema);
  }
  return viewKeyDependencies(views, keys, schemas, viewSchema);
}

async function readMysqlSchema(db: Knex): Promise<RawSchema> {
  const columnRows = await queryRows<ColumnInfoRow>(db, MYSQL_COLUMNS_WITH_VIEWS_SQL);
  const fkRows = await queryRows<ForeignKeyRow>(db, MYSQL_FK_SQL);
  const relations = await readCatalogue(db, 'mysql', '');
  const foldNames = await mysqlLowerCasesTables(db);
  const dbNameRows = await queryRows<Record<string, unknown>>(db, 'SELECT DATABASE() AS db');
  const viewSchema = String(dbNameRows[0]?.db ?? '');
  const catalogColumns = new Map<string, Map<string, string>>();
  const catalogTables = new Map<string, string>();
  for (const row of columnRows) {
    const table = String(row.table);
    catalogTables.set(table.toLowerCase(), table);
    const columns = catalogColumns.get(table.toLowerCase()) ?? new Map<string, string>();
    columns.set(String(row.name).toLowerCase(), String(row.name));
    catalogColumns.set(table.toLowerCase(), columns);
  }
  const spellTable = (table: string): string => catalogTables.get(table.toLowerCase()) ?? table;
  const spell = (table: string, column: string): string =>
    catalogColumns.get(table.toLowerCase())?.get(column.toLowerCase()) ?? column;
  const viewKeyDeps = (await readMysqlViewKeyDeps(db, viewSchema)).map((dependency) => ({
    ...dependency,
    baseSchema: viewSchema,
    baseTable: spellTable(dependency.baseTable),
    viewTable: spellTable(dependency.viewTable),
    columns: dependency.columns.map((entry) => ({
      column: spell(dependency.baseTable, entry.column),
      viewColumns: entry.viewColumns.map((column) => spell(dependency.viewTable, column)),
    })),
  }));
  return {
    ...buildRawSchema(normalizeMysqlBooleans(columnRows), fkRows, relations, undefined, undefined, undefined, undefined, undefined, viewKeyDeps),
    ...(foldNames ? {} : { caseSensitiveNames: true }),
  };
}

/**
 * Quotes a name read from the catalogue — a domain or a routine — as a
 * schema-qualified identifier, every part verbatim (`Catalog/Identifiers.hs`
 * `escapeIdent`: wrap in `"` and double a `"`). The domain columns come
 * schema-qualified (`"public"."color"`), so a domain the search path cannot
 * see (the login's path has no `public`) still resolves.
 */
function quoteDomainName(name: string): string {
  if (name.startsWith('"')) return name;
  return name
    .split('.')
    .map((part) => `"${part.replace(/"/g, '""')}"`)
    .join('.');
}

/** Reads the view catalogue of an engine (none for PostgreSQL family / SQLite). */
async function readCatalogue(db: Knex, dialect: string, schema: string): Promise<Map<string, RawRelation>> {
  const relations = new Map<string, RawRelation>();
  const catalog = viewCatalog(dialect);
  if (!catalog) return relations;
  const rows = await readRelations((sql, bindings) => queryRows<Record<string, unknown>>(db, sql, bindings), catalog, schema);
  for (const row of rows) {
    // The relation keeps the catalogue's spelling; `foldRawSchema` folds it for
    // the engines that match names without regard to case, and a MySQL server
    // with `lower_case_table_names = 0` keeps every name exact.
    relations.set(row.name, relationCapabilities(row));
  }
  return relations;
}

function normalizeBooleans(row: ColumnInfoRow): Pick<ColumnInfoRow, 'nullable' | 'isGenerated' | 'isPrimaryKey' | 'isUnique'> {
  return {
    nullable: toBool(row.nullable),
    isGenerated: toBool(row.isGenerated),
    isPrimaryKey: toBool(row.isPrimaryKey),
    isUnique: toBool(row.isUnique),
  };
}

/** MySQL / MariaDB return 1/0 and `b'1'` for boolean columns. */
function normalizeMysqlBooleans(rows: ColumnInfoRow[]): ColumnInfoRow[] {
  return rows.map((row) => ({ ...row, ...normalizeBooleans(row) }));
}

async function buildRawSchemaAsync(dummy: never): Promise<never> {
  return dummy;
}

function toBool(value: unknown): boolean {
  return value === true || value === 1 || value === '1' || value === 'b\'1\'';
}

// ---------------------------------------------------------------------------
// SQLite
// ---------------------------------------------------------------------------

async function readSqliteSchema(db: Knex): Promise<RawSchema> {
  const tableRows = await queryRows<Record<string, unknown>>(db, SQLITE_RELATIONS_SQL);

  const columns = new Map<string, ColumnMeta[]>();
  const primaryKeys = new Map<string, string[]>();
  const foreignKeys: ForeignKeyRow[] = [];
  const relations = new Map<string, RawRelation>();

  for (const tableRow of tableRows) {
    const table = String(tableRow.name);
    // SQLite views accept no DML at all (only INSTEAD OF triggers could, and
    // the catalogue cannot report those), so all three verbs are false.
    const relation = relationCapabilities({ name: table, kind: sqliteKind(tableRow.kind), insertable: 0, updatable: 0, deletable: 0 });
    if (relation.kind !== 'table') relations.set(table, relation);
    // `PRAGMA table_info` resolves a view's columns from its SELECT (types are
    // empty for expressions) and reports no primary key, which is what we want.
    const info = await queryRows<Record<string, unknown>>(db, sqliteTableInfoSql(table));
    const indexList = await queryRows<Record<string, unknown>>(db, sqliteIndexListSql(table));
    const foreignKeyList = await queryRows<Record<string, unknown>>(db, sqliteForeignKeyListSql(table));

    const uniqueColumns = new Set<string>();
    for (const index of indexList) {
      if (!toBool(index.unique)) continue;
      const indexColumns = await queryRows<Record<string, unknown>>(db, sqliteIndexInfoSql(String(index.name)));
      if (indexColumns.length === 1 && indexColumns[0]) uniqueColumns.add(String(indexColumns[0].name));
    }

    const pkColumns: string[] = [];
    const pkCount = info.filter((row) => Number(row.pk ?? 0) > 0).length;
    const tableColumns: ColumnMeta[] = info.map((row) => {
      const name = String(row.name);
      const isPrimaryKey = Number(row.pk ?? 0) > 0;
      if (isPrimaryKey) pkColumns.push(name);
      return makeColumn({
        table,
        name,
        dataType: String(row.type ?? '').toLowerCase(),
        nullable: !toBool(row.notnull) && !isPrimaryKey,
        defaultValue: row.dflt_value,
        // Only a one-column `INTEGER PRIMARY KEY` aliases the rowid and is
        // filled in by SQLite; in a composite key `id` is an ordinary column.
        isGenerated: pkCount === 1 && isPrimaryKey && /integer/i.test(String(row.type ?? '')),
        isPrimaryKey,
        // A composite key identifies a row by its whole column list, so no one
        // of its columns is unique on its own.
        isUnique: (isPrimaryKey && pkCount === 1) || uniqueColumns.has(name),
      });
    });

    // `PRAGMA foreign_key_list` gives one row per column pair; `id` groups the
    // pairs of one constraint (two composite keys point at two tables, so the
    // target table is part of the name too).
    for (const fk of foreignKeyList) {
      const sourceColumn = String(fk.from);
      const targetTable = String(fk.table);
      const targetColumn = fk.to != null ? String(fk.to) : '';
      foreignKeys.push({
        name: `sqlite_fk_${table}_${String(fk.id)}_${targetTable}`,
        sourceTable: table,
        sourceColumn,
        targetTable,
        targetColumn: targetColumn || (await primaryKeyOf(db, targetTable)) || 'id',
      });
    }

    columns.set(table, tableColumns);
    primaryKeys.set(table, pkColumns);
  }

  return { columns, primaryKeys, foreignKeys, relations };
}

function sqliteKind(kind: unknown): RelationKind {
  return String(kind ?? 'table').trim().toLowerCase() === 'view' ? 'view' : 'table';
}

async function primaryKeyOf(db: Knex, table: string): Promise<string | null> {
  const info = await queryRows<Record<string, unknown>>(db, sqliteTableInfoSql(table));
  const pk = info.find((row) => Number(row.pk ?? 0) > 0);
  return pk ? String(pk.name) : null;
}

// ---------------------------------------------------------------------------
// MSSQL
// ---------------------------------------------------------------------------

const MSSQL_COLUMNS_SQL = `
  SELECT t.name AS "table",
         c.name AS "name",
         LOWER(ty.name) AS "dataType",
         c.is_nullable AS "nullable",
         dc.definition AS "defaultValue",
         c.is_identity AS "isGenerated",
         CAST(CASE WHEN pk.column_id IS NOT NULL THEN 1 ELSE 0 END AS bit) AS "isPrimaryKey",
         CAST(CASE WHEN uq.column_id IS NOT NULL THEN 1 ELSE 0 END AS bit) AS "isUnique"
  FROM sys.tables t
  JOIN sys.columns c ON c.object_id = t.object_id
  JOIN sys.types ty ON ty.user_type_id = c.user_type_id
  LEFT JOIN sys.default_constraints dc ON dc.object_id = c.default_object_id
  LEFT JOIN (
    SELECT ic.object_id, ic.column_id
    FROM sys.indexes i
    JOIN sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id
    WHERE i.is_primary_key = 1
  ) pk ON pk.object_id = c.object_id AND pk.column_id = c.column_id
  LEFT JOIN (
    SELECT ic.object_id, ic.column_id
    FROM sys.indexes i
    JOIN sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id
    WHERE i.is_unique = 1 AND i.is_primary_key = 0
  ) uq ON uq.object_id = c.object_id AND uq.column_id = c.column_id
  WHERE t.is_ms_shipped = 0
  ORDER BY t.name, c.column_id
`;

const MSSQL_FK_SQL = `
  SELECT fk.name AS "name",
         st.name AS "sourceTable",
         sc.name AS "sourceColumn",
         tt.name AS "targetTable",
         tc.name AS "targetColumn"
  FROM sys.foreign_key_columns f
  JOIN sys.foreign_keys fk ON fk.object_id = f.constraint_object_id
  JOIN sys.tables st ON st.object_id = f.parent_object_id
  JOIN sys.columns sc ON sc.object_id = f.parent_object_id AND sc.column_id = f.parent_column_id
  JOIN sys.tables tt ON tt.object_id = f.referenced_object_id
  JOIN sys.columns tc ON tc.object_id = f.referenced_object_id AND tc.column_id = f.referenced_column_id
  ORDER BY fk.name, f.constraint_column_id
`;

/*
 * SQL Server keeps a view's statement in `sys.sql_modules.definition` (with
 * the `CREATE VIEW ... AS` header); the keys of its base tables come from
 * `sys.key_constraints` and `sys.foreign_keys`. Both are read so a view over a
 * table exposes the table's primary key and foreign keys, as the PostgreSQL
 * reader derives them from `pg_rewrite`.
 */
const MSSQL_VIEW_KEY_DEPS_SQL = `
  SELECT v.name AS [viewName],
         m.definition AS [text]
  FROM sys.views v
  JOIN sys.sql_modules m ON m.object_id = v.object_id
  WHERE v.is_ms_shipped = 0
  ORDER BY v.name
`;

const MSSQL_VIEW_KEYS_SQL = `
  SELECT kc.name AS [name],
         t.name AS [table],
         SCHEMA_NAME(t.schema_id) AS [schema],
         'p' AS [type],
         c.name AS [column],
         ic.key_ordinal AS [position]
  FROM sys.key_constraints kc
  JOIN sys.tables t ON t.object_id = kc.parent_object_id
  JOIN sys.index_columns ic ON ic.object_id = kc.parent_object_id AND ic.index_id = kc.unique_index_id
  JOIN sys.columns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id
  WHERE kc.type = 'PK'
  UNION ALL
  SELECT fk.name AS [name],
         t.name AS [table],
         SCHEMA_NAME(t.schema_id) AS [schema],
         'f' AS [type],
         c.name AS [column],
         fkc.constraint_column_id AS [position]
  FROM sys.foreign_keys fk
  JOIN sys.tables t ON t.object_id = fk.parent_object_id
  JOIN sys.foreign_key_columns fkc ON fkc.constraint_object_id = fk.object_id
  JOIN sys.columns c ON c.object_id = fkc.parent_object_id AND c.column_id = fkc.parent_column_id
  ORDER BY [type], [table], [name], [position]
`;

const MSSQL_REF_KEYS_SQL = `
  SELECT fk.name AS [name],
         t.name AS [table],
         SCHEMA_NAME(t.schema_id) AS [schema],
         c.name AS [column],
         fkc.constraint_column_id AS [position]
  FROM sys.foreign_keys fk
  JOIN sys.foreign_key_columns fkc ON fkc.constraint_object_id = fk.object_id
  JOIN sys.tables t ON t.object_id = fkc.referenced_object_id
  JOIN sys.columns c ON c.object_id = fkc.referenced_object_id AND c.column_id = fkc.referenced_column_id
  ORDER BY fk.name, t.name, fkc.constraint_column_id
`;

async function readMssqlViewKeyDeps(db: Knex, viewSchema: string, tableColumns: ReadonlyMap<string, string[]>): Promise<ViewKeyDependency[]> {
  const viewRows = await queryRows<{ viewName: string; text: string | null }>(db, MSSQL_VIEW_KEY_DEPS_SQL);
  if (viewRows.length === 0) return [];
  const keyRows = await queryRows<{ name: string; table: string; schema: string; type: string; column: string }>(
    db,
    MSSQL_VIEW_KEYS_SQL,
  );
  const refRows = await queryRows<{ name: string; table: string; schema: string; column: string }>(db, MSSQL_REF_KEYS_SQL);
  const keys: ViewKeyConstraint[] = [];
  const grouped = new Map<string, ViewKeyConstraint>();
  const schemas = new Map<string, string>();
  for (const row of keyRows) {
    const type = row.type === 'p' ? 'p' : row.type === 'f' ? 'f' : undefined;
    if (type === undefined) continue;
    schemas.set(String(row.table).toLowerCase(), String(row.schema));
    const key = `${row.name}\u0000${row.table}\u0000${type}`;
    const existing = grouped.get(key);
    if (existing) existing.columns.push(String(row.column));
    else {
      const entry: ViewKeyConstraint = { name: String(row.name), table: String(row.table), type, columns: [String(row.column)] };
      grouped.set(key, entry);
      keys.push(entry);
    }
  }
  // The referenced columns of each foreign key, in the target key's order.
  const refColumns = new Map<string, { name: string; table: string; columns: string[] }>();
  for (const row of refRows) {
    const key = `${row.name}\u0000${row.table}`;
    const entry = refColumns.get(key) ?? { name: String(row.name), table: String(row.table), columns: [] };
    entry.columns.push(String(row.column));
    refColumns.set(key, entry);
    if (!schemas.has(String(row.table).toLowerCase())) schemas.set(String(row.table).toLowerCase(), String(row.schema));
  }
  for (const entry of refColumns.values()) {
    if (entry.columns.length === 0) continue;
    keys.push({ name: entry.name, table: entry.table, type: 'f_ref', columns: entry.columns });
  }
  const views = viewRows.map((row) => ({ name: String(row.viewName), text: String(row.text ?? '') }));
  return viewKeyDependencies(views, keys, schemas, viewSchema, tableColumns);
}

async function readMssqlSchema(db: Knex, schema = ''): Promise<RawSchema> {
  const catalog = viewCatalog('mssql');
  // `sys.objects` (U + V) already spans tables and views, so the view-aware
  // column query replaces the table-only one.
  const columnRows = await queryRows<ColumnInfoRow>(db, catalog?.columnsSql ?? MSSQL_COLUMNS_SQL);
  const fkRows = await queryRows<ForeignKeyRow>(db, MSSQL_FK_SQL);
  const relations = await readCatalogue(db, 'mssql', '');
  const viewSchema = schema === '' ? 'dbo' : schema;
  const catalogColumns = new Map<string, Map<string, string>>();
  const catalogTables = new Map<string, string>();
  const tableColumns = new Map<string, string[]>();
  for (const row of columnRows) {
    const table = String(row.table);
    catalogTables.set(table.toLowerCase(), table);
    const columns = catalogColumns.get(table.toLowerCase()) ?? new Map<string, string>();
    columns.set(String(row.name).toLowerCase(), String(row.name));
    catalogColumns.set(table.toLowerCase(), columns);
    const names = tableColumns.get(table.toLowerCase()) ?? [];
    names.push(String(row.name));
    tableColumns.set(table.toLowerCase(), names);
  }
  const spellTable = (table: string): string => catalogTables.get(table.toLowerCase()) ?? table;
  const spell = (table: string, column: string): string =>
    catalogColumns.get(table.toLowerCase())?.get(column.toLowerCase()) ?? column;
  const viewKeyDeps = (await readMssqlViewKeyDeps(db, viewSchema, tableColumns)).map((dependency) => ({
    ...dependency,
    // The relation's name is folded like every other constraint name on a
    // case-insensitive engine, so the dependency's key is too:
    // \`bar_fooId_fkey\` would not match \`bar_fooid_fkey\`.
    constraint: dependency.constraint.toLowerCase(),
    baseTable: spellTable(dependency.baseTable),
    viewTable: spellTable(dependency.viewTable),
    columns: dependency.columns.map((entry) => ({
      column: spell(dependency.baseTable, entry.column),
      viewColumns: entry.viewColumns.map((column) => spell(dependency.viewTable, column)),
    })),
  }));
  // A case-sensitive collation tells names apart the way PostgreSQL does, so
  // the cache keeps every spelling (`"UnitTest"` is not `unittest`).
  const collationRows = await queryRows<{ collation: string | null }>(
    db,
    `SELECT CAST(DATABASEPROPERTYEX(DB_NAME(), 'Collation') AS nvarchar(128)) AS collation`,
  );
  const caseSensitive = String(collationRows[0]?.collation ?? '').toUpperCase().includes('_CS_');
  return {
    ...buildRawSchema(
      columnRows.map((row) => ({ ...row, ...normalizeBooleans(row) })),
      fkRows,
      relations,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      viewKeyDeps,
    ),
    ...(caseSensitive ? { caseSensitiveNames: true } : {}),
  };
}

// ---------------------------------------------------------------------------
// Oracle
// ---------------------------------------------------------------------------

// `?` is the owning schema; an empty string means `current_schema`.
/**
 * Columns of tables *and* views (`all_tab_cols` spans both; the former
 * `NOT EXISTS all_views` filter is what kept `/view` at 404 PGRST205).
 */
const ORACLE_COLUMNS_SQL = ORACLE_OBJECT_COLUMNS_SQL;

const ORACLE_FK_SQL = `
  SELECT a.constraint_name AS "name",
         a.table_name AS "sourceTable",
         ac.column_name AS "sourceColumn",
         a.r_constraint_name AS "targetConstraint",
         rcc.column_name AS "targetColumn",
         r.table_name AS "targetTable"
  FROM all_constraints a
  JOIN all_cons_columns ac ON ac.owner = a.owner AND ac.constraint_name = a.constraint_name
  JOIN all_cons_columns rcc ON rcc.owner = a.owner AND rcc.constraint_name = a.r_constraint_name AND rcc.position = ac.position
  JOIN all_constraints r ON r.owner = a.owner AND r.constraint_name = a.r_constraint_name
  LEFT JOIN all_views v ON v.owner = a.owner AND v.view_name = a.table_name
  WHERE a.constraint_type = 'R' AND a.owner = ${ORACLE_SCOPE}
    AND v.view_name IS NULL
`;

const ORACLE_VIEW_KEY_DEPS_SQL = `
  SELECT v.view_name AS "viewName",
         v.text_vc AS "text"
  FROM all_views v
  WHERE v.owner = ${ORACLE_SCOPE}
    AND NOT EXISTS (SELECT 1 FROM all_mviews m WHERE m.owner = v.owner AND m.mview_name = v.view_name)
  ORDER BY v.view_name
`;

/*
 * The primary keys, unique keys and foreign keys of the tables a view reads,
 * with their columns in key order: the keys the PostgreSQL reader finds in
 * \`pg_constraint\`. For a foreign key the columns are the key's own (\`contype = 'f'\`)
 * and, separately, the columns it references (\`f_ref\`).
 */
const ORACLE_VIEW_KEYS_SQL = `
  SELECT c.constraint_name AS "name",
         c.table_name AS "table",
         c.constraint_type AS "type",
         cc.column_name AS "column",
         cc.position AS "position",
         r.table_name AS "targetTable"
  FROM all_constraints c
  JOIN all_cons_columns cc ON cc.owner = c.owner AND cc.constraint_name = c.constraint_name
  LEFT JOIN all_constraints r ON r.owner = c.owner AND r.constraint_name = c.r_constraint_name
  WHERE c.owner = ${ORACLE_SCOPE}
    AND c.constraint_type IN ('P', 'U', 'R')
    AND c.table_name IN (SELECT table_name FROM all_tables WHERE owner = ${ORACLE_SCOPE})
  ORDER BY c.constraint_name, cc.position
`;

const ORACLE_REF_KEYS_SQL = `
  SELECT c.constraint_name AS "name",
         c.table_name AS "sourceTable",
         r.table_name AS "table",
         rcc.column_name AS "column",
         rcc.position AS "position"
  FROM all_constraints c
  JOIN all_constraints r ON r.owner = c.owner AND r.constraint_name = c.r_constraint_name
  JOIN all_cons_columns rcc ON rcc.owner = r.owner AND rcc.constraint_name = r.constraint_name
  WHERE c.owner = ${ORACLE_SCOPE}
    AND c.constraint_type = 'R'
    AND rcc.position IS NOT NULL
    AND c.table_name IN (SELECT table_name FROM all_tables WHERE owner = ${ORACLE_SCOPE})
  ORDER BY c.constraint_name, r.table_name, rcc.position
`;

async function readOracleViewKeyDeps(db: Knex, scope: string): Promise<ViewKeyDependency[]> {
  const bindings = (sql: string): string[] => Array.from({ length: (sql.match(/\?/g) ?? []).length }, () => scope);
  const viewRows = await queryRows<{ viewName: string; text: string }>(db, ORACLE_VIEW_KEY_DEPS_SQL, bindings(ORACLE_VIEW_KEY_DEPS_SQL));
  if (viewRows.length === 0) return [];
  const keyRows = await queryRows<{ name: string; table: string; type: string; column: string; position: number; targetTable: string | null }>(
    db,
    ORACLE_VIEW_KEYS_SQL,
    bindings(ORACLE_VIEW_KEYS_SQL),
  );
  const refRows = await queryRows<{ name: string; table: string; column: string; position: number; sourceTable: string }>(db, ORACLE_REF_KEYS_SQL, bindings(ORACLE_REF_KEYS_SQL));
  const keys: ViewKeyConstraint[] = [];
  const grouped = new Map<string, ViewKeyConstraint>();
  for (const row of keyRows) {
    const type = row.type === 'P' ? 'p' : row.type === 'R' ? 'f' : undefined;
    if (type === undefined) continue;
    const key = `${row.name}\u0000${row.table}\u0000${type}`;
    const existing = grouped.get(key);
    if (existing) existing.columns.push(String(row.column));
    else {
      const entry: ViewKeyConstraint = { name: String(row.name), table: String(row.table), type, columns: [String(row.column)] };
      grouped.set(key, entry);
      keys.push(entry);
    }
  }
  // The referenced columns of each foreign key, in their target key's order:
  // the target table and its key columns (the `f_ref` dependency).
  const refColumns = new Map<string, { name: string; table: string; columns: string[] }>();
  for (const row of refRows) {
    const key = `${row.name}\u0000${row.sourceTable}\u0000${row.table}`;
    const entry = refColumns.get(key) ?? { name: String(row.name), table: String(row.table), columns: [] };
    entry.columns.push(String(row.column));
    refColumns.set(key, entry);
  }
  for (const entry of refColumns.values()) {
    if (entry.columns.length === 0) continue;
    keys.push({ name: entry.name, table: entry.table, type: 'f_ref', columns: entry.columns });
  }
  const views = viewRows.map((row) => ({ name: String(row.viewName), text: String(row.text ?? '') }));
  const schemas = new Map<string, string>();
  for (const key of keys) {
    if (!key.table) continue;
    schemas.set(key.table.toLowerCase(), scope);
  }
  return viewKeyDependencies(views, keys, schemas, scope);
}

async function readOracleSchema(db: Knex, schema = ''): Promise<RawSchema> {
  // Oracle stores unquoted identifiers upper-case.
  const scope = schema.toUpperCase();
  const columnsSql = viewCatalog('oracle')?.columnsSql ?? ORACLE_COLUMNS_SQL;
  const columnRows = await queryRows<ColumnInfoRow & { targetConstraint?: string }>(db, columnsSql, [scope]);
  const fkRows = await queryRows<ForeignKeyRow & { targetConstraint?: string }>(db, ORACLE_FK_SQL, [scope]);
  const relations = await readCatalogue(db, 'oracle', scope);

  // The unique index lookup is separate so the main query stays cheap. It
  // starts from the constraint (a handful of rows) instead of correlating
  // `all_tab_columns` with an `EXISTS` subquery, which Oracle plans as a
  // full-catalogue scan per column (seconds on a 200-table schema).
  const uniqueRows = await queryRows<{ table: string; name: string }>(
    db,
    `SELECT cc.table_name AS "table", cc.column_name AS "name"
     FROM all_constraints c
     JOIN all_cons_columns cc ON cc.owner = c.owner AND cc.constraint_name = c.constraint_name AND cc.table_name = c.table_name
     WHERE c.owner = ${ORACLE_SCOPE} AND c.constraint_type = 'U'`,
    [scope],
  );
  const unique = new Set(uniqueRows.map((row) => `${row.table}.${row.name}`));
  // The parser reads SQL text, where Oracle identifiers are written in either
  // case; the relation has to name columns as the catalogue spells them
  // (`CLIENT_ID`, not `client_id`) so the join quotes a column that exists.
  const catalogColumns = new Map<string, Map<string, string>>();
  const catalogTables = new Map<string, string>();
  for (const row of columnRows) {
    const table = String(row.table);
    catalogTables.set(table.toLowerCase(), table);
    const key = table.toLowerCase();
    const columns = catalogColumns.get(key) ?? new Map<string, string>();
    columns.set(String(row.name).toLowerCase(), String(row.name));
    catalogColumns.set(key, columns);
  }
  const spellTable = (table: string): string => catalogTables.get(table.toLowerCase()) ?? table;
  const spell = (table: string, column: string): string =>
    catalogColumns.get(table.toLowerCase())?.get(column.toLowerCase()) ?? column;
  const viewKeyDeps = (await readOracleViewKeyDeps(db, scope)).map((dependency) => ({
    ...dependency,
    // Oracle spells unquoted constraint names upper-case; the relation name is
    // folded (see the foreign-key relation below), so the dependency's key is too.
    constraint: dependency.constraint.toLowerCase(),
    baseTable: spellTable(dependency.baseTable),
    viewTable: spellTable(dependency.viewTable),
    columns: dependency.columns.map((entry) => ({
      column: spell(dependency.baseTable, entry.column),
      viewColumns: entry.viewColumns.map((column) => spell(dependency.viewTable, column)),
    })),
  }));

  return buildRawSchema(
    columnRows.map((row) => ({
      ...row,
      ...normalizeBooleans(row),
      isUnique: unique.has(`${row.table}.${row.name}`),
    })),
    fkRows,
    relations,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    viewKeyDeps,
  );
}

// ---------------------------------------------------------------------------
// shared
// ---------------------------------------------------------------------------

function buildRawSchema(
  columnRows: ColumnInfoRow[],
  foreignKeys: ForeignKeyRow[],
  relations: Map<string, RawRelation> = new Map(),
  representations?: Map<string, DataRepresentation>,
  baseTypes: Map<string, string> = new Map(),
  computedColumns: Map<string, ComputedColumnMeta[]> = new Map(),
  /** MySQL: no aggregates as media handlers, so this stays unset. */
  mediaHandlers: MediaHandlerMeta[] = [],
  /** Computed relationships of each relation, keyed by relation name. */
  computedRelations: Map<string, ComputedRelationMeta[]> = new Map(),
  /** How a view's columns select the key columns of its base tables. */
  viewKeyDeps: ViewKeyDependency[] = [],
  viewBaseForeignKeys: ForeignKeyRow[] = [],
  returnedRelations: Map<string, string> = new Map(),
): RawSchema {
  const columns = new Map<string, ColumnMeta[]>();
  const primaryKeys = new Map<string, string[]>();

  for (const row of columnRows) {
    // Relations are keyed by the name the engine reports, so `test."Foo"` and
    // `test.foo` are two entries (`SchemaCache.hs:101`: `HashMap Schema
    // (HashMap TableName ...)`). A request has to spell the name it means.
    const table = row.table;
    const list = columns.get(table) ?? [];
    const column = makeColumn(row);
    list.push(column);
    columns.set(table, list);
    if (row.isPrimaryKey) {
      const pk = primaryKeys.get(table) ?? [];
      pk.push(row.name);
      primaryKeys.set(table, pk);
    }
  }

  return {
    columns,
    primaryKeys,
    foreignKeys,
    relations,
    baseTypes,
    computedColumns,
    computedRelations,
    ...(viewKeyDeps.length > 0 ? { viewKeyDeps } : {}),
    ...(viewBaseForeignKeys.length > 0 ? { viewBaseForeignKeys } : {}),
    ...(returnedRelations.size > 0 ? { returnedRelations } : {}),
    ...(representations ? { representations } : {}),
    ...(mediaHandlers.length > 0 ? { mediaHandlers } : {}),
  };
}

async function queryRows<T>(db: Knex, sql: string, bindings: readonly (string | string[])[] = []): Promise<T[]> {
  const result = await db.raw(sql, bindings);
  // knex 3 wraps the rows in the result array: `[[rows], fields]`.
  const rows = Array.isArray(result) && Array.isArray(result[0]) ? result[0] : result;
  // The queries alias every column explicitly, so no key folding is needed here
  // (folding would lowercase `isPrimaryKey` and friends).
  return unwrapRows(rows as unknown) as T[];
}

function unwrapRows(result: unknown): unknown[] {
  if (Array.isArray(result)) return result;
  if (result && typeof result === 'object' && Array.isArray((result as { rows?: unknown[] }).rows)) {
    return (result as { rows: unknown[] }).rows;
  }
  return [];
}

