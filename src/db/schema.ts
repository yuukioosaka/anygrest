import type { Knex } from 'knex';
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
  sourceTable: string;
  sourceColumn: string;
  targetTable: string;
  targetColumn: string;
  /** `one` when the fk column is unique, `many` otherwise. */
  cardinality: 'one' | 'many';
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
}

/** A stored function exposed at `/rpc/:name` (PostgREST `pg_proc` entry). */
export interface FunctionMeta {
  name: string;
  /** Lower-case argument names; unnamed arguments are `null`. */
  arguments: Array<{ name: string | null; type: string }>;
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
  tableColumns?: Array<{ name: string | null; type: string }>;
  /**
   * The declared spelling of every parameter, in `proargnames` order (positional
   * parameters first, then OUT/INOUT ones). Only set when it differs from the
   * lower-case `arguments`, so a quoted parameter (`"fullName"`) is passed to the
   * routine as written (`QueryBuilder.hs:229` `pgFmtIdent (ppName a)`).
   */
  rawArgumentNames?: Array<string | null>;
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
    readonly db: Knex,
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
  ) {
    this.schema = schema;
    // The map is keyed with `key()`; `name` is the spelling the request sees.
    this.tables = new Map();
    for (const [name, table] of tables) this.tables.set(this.key(name), table);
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
      // `country?select=name,id(name)`: the name is a key column, not a table,
      // so the hint selects on the parent and the alias is the parent too.
      const target = this.tables.has(alias) || !isOwnColumn(table, alias) ? alias : table.name;
      const hinted = this.hintedReference(table, target, hints, embed);
      return hinted ? override(hinted) : undefined;
    }

    const forward = table.forward.filter((rel) => rel.targetTable === alias);
    const reverse = table.reverse.filter((rel) => rel.sourceTable === alias);
    // An embed named after a *column* of this table rather than the related
    // table (`country?select=name,id(name)`, where `id` is the key column the
    // reverse foreign key points at) names the relation that column keys, in
    // either direction. `alias` is no table at all in that case, so looking for
    // a relation to it finds nothing and the column is retried on the parent
    // (`Plan.hs` `findRel` resolves a name as a table, a constraint or a key
    // column of the relation, `QuerySpec.hs:843-861`).
    if (forward.length === 0 && reverse.length === 0 && !this.tables.has(alias) && isOwnColumn(table, alias)) {
      return this.reference(tableName, tableName, [alias], embed, cardinality);
    }
    // PostgREST keeps only the M2M relation when a junction table joins the two
    // tables (`SchemaCache.hs` `addM2MRels`): the pair is embedded, not the
    // intermediate table nor the plain foreign keys around it.
    const m2mForward = forward.filter((rel) => rel.junction !== undefined);
    const m2mReverse = reverse.filter((rel) => rel.junction !== undefined);
    const plainForward = forward.filter((rel) => rel.junction === undefined);
    const plainReverse = reverse.filter((rel) => rel.junction === undefined);
    // A constraint is one column list, not a set of rows: the cache lists it
    // once per key column (a composite key used as a foreign key,
    // `students_info(id, code) -> students(id, code)`) and once per direction
    // (`capital -> country`, `country -> capital`). PostgREST looks a relation
    // up by the target's name and gets one relationship per constraint
    // (`SchemaCache.hs` `addInverseRels`, `Plan.hs:645-730` `findRel`), so the
    // rows are grouped by constraint and an unqualified embed resolves to the
    // group. Only plain relations are grouped: a many-to-many pair is a single
    // relation carrying its junction.
    const byConstraint = new Map<string, RelationReference[]>();
    for (const rel of [...plainForward, ...plainReverse]) {
      const ref: RelationReference = { meta: rel, forward: isForwardReference(table, rel, alias) };
      byConstraint.set(rel.name, [...(byConstraint.get(rel.name) ?? []), ref]);
    }
    const candidates =
      m2mForward.length > 0
        ? m2mForward
        : m2mReverse.length > 0
          ? m2mReverse
          : [...byConstraint.values()].map((group) => group[0]!.meta);
    if (candidates.length > 1) {
      throw new AnygrestError(
        300,
        'PGRST201',
        `Could not embed because more than one relationship was found for '${table.name}' and '${alias}'`,
        null,
        `Ambiguous embed '${embed ?? alias}': add a hint (\`${alias}!<fk|column>\`) to pick one of ${candidates.length} relationships`,
      );
    }
    // A one-to-one relationship is listed from both tables; the row that joins
    // on this table's own columns is the forward one (`addInverseRels` flips
    // `isParent` for the inverse).
    const rows = byConstraint.get(candidates[0]?.name ?? '') ?? [];
    const picked = rows.find((ref) => ref.forward) ?? rows[0];
    const meta = picked?.meta ?? candidates[0];
    if (!meta) return undefined;
    return override({ meta, forward: picked?.forward ?? isForwardReference(table, meta, alias) });
  }

  /**
   * The plain one-to-many/many-to-one relations of a table, ignoring the
   * many-to-many pairs. An explicit hint that names an edge of a junction table
   * still embeds the intermediate table, like PostgREST's `!<fk>` hints.
   */
  plainReference(tableName: string, alias: string, hints: readonly string[] = []): RelationReference | undefined {
    const table = this.tables.get(tableName);
    if (!table) return undefined;
    const matches = (rel: RelationMeta): boolean =>
      (rel.targetTable === alias || rel.sourceTable === alias) && rel.junction === undefined;
    const named =
      hints.length > 0
        ? [...table.forward, ...table.reverse].find(
            (rel) => matches(rel) && (rel.name === hints[hints.length - 1] || rel.sourceColumn === hints[hints.length - 1]),
          )
        : undefined;
    const meta = named ?? [...table.forward, ...table.reverse].find(matches);
    if (!meta) return undefined;
    const forward = table.forward.includes(meta) && meta.targetTable === alias;
    return { meta, forward };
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
    const candidates: RelationReference[] = [];
    // Every hint has to select something on its own, otherwise a typo combined
    // with a valid hint would silently pick a relation.
    let hintsMatched = true;
    // A junction table is also a table of the schema, so a hint naming it
    // resolves the embed to the junction itself rather than to the related
    // table (`users?select=*,users_tasks(...)`). A hint that names the junction
    // of a pair this table reaches embeds the pair instead (`files!touched_files`,
    // `Plan.hs:667` matches it as `matchJunction`): `addM2MRels` replaces the
    // junction's own key with it, so the pair wins over the intermediate row.
    const hintedJunction = hints.length === 1 ? this.table(hints[0]!) : undefined;
    if (hintedJunction !== undefined) {
      const pairs = [...table.forward, ...table.reverse].filter(
        (rel) =>
          rel.junction !== undefined &&
          rel.junction.table === hintedJunction.name &&
          rel.targetTable === alias,
      );
      if (pairs.length > 0) {
        const target = pairs[0]!.targetTable;
        const pair = pairs.find((rel) => rel.targetTable === target);
        if (pair) return { meta: pair, forward: table.forward.includes(pair) };
      }
      const name = hintedJunction.name;
      const toJunction = table.forward.find((rel) => rel.junction !== undefined && rel.junction.table === name);
      if (toJunction) return { meta: toJunction, forward: true };
      const fromJunction = table.reverse.find((rel) => rel.junction !== undefined && rel.junction.table === name);
      if (fromJunction) return { meta: fromJunction, forward: false };
    }
    // The junction table's own name addresses the many-to-many relation when it
    // is the only such relation between the tables (`many<->many relation
    // reverse` in PostgREST's query spec: `users?select=id,tasks(id)`).
    const viaJunction = [
      ...table.forward.filter(
        (rel) => rel.junction !== undefined && hints.every((hint) => hint === rel.junction?.table),
      ),
      ...table.reverse.filter(
        (rel) => rel.junction !== undefined && hints.every((hint) => hint === rel.junction?.table),
      ),
    ].filter((rel) => rel.targetTable === alias || rel.sourceTable === alias);
    if (viaJunction.length === 1 && viaJunction[0]) {
      const meta = viaJunction[0];
      return { meta, forward: table.forward.includes(meta) };
    }
    /** The table a hint names, when the hint is a table of the schema. */
    const viaTableName = hints.length === 1 ? this.table(hints[0]!)?.name : undefined;
    const viaTable = viaTableName !== undefined ? this.table(viaTableName) : undefined;
    for (const hint of hints) {
      // A hint that is a table names the table the relation goes through
      // (`files!touched_files`, the junction between the two tables).
      const relationTarget = viaTableName !== undefined && viaTableName !== alias ? viaTableName : alias;
      // A junction table names the many-to-many relation it joins through
      // (`tasks!users_tasks`, `Plan.hs:667` `matchJunction` matches the hint
      // against `qiName junTable` only, not against the junction's foreign keys).
      // The pair's metadata is built from the junction's columns, so the related
      // table is its target whichever side this table stands on.
      const junction = [...table.forward, ...table.reverse].filter(
        (rel) => rel.junction !== undefined && rel.junction.table === hint && rel.targetTable === alias,
      );
      // The many-to-one and one-to-many views of a foreign key are the same
      // relation, so a constraint or column name selects it either way.
      // When the hint names a junction whose pair reaches the target, the pair is
      // what the request selects: PostgREST replaces the junction's own key with
      // it (`addM2MRels`), so the key is not a candidate of its own.
      const plainRelations = [...table.forward, ...table.reverse].filter(
        (rel) =>
          rel.junction === undefined &&
          (rel.targetTable === relationTarget || rel.sourceTable === relationTarget) &&
          !isJunctionKey(viaTable, rel),
      );
      const named = plainRelations.find(
        (rel) => rel.name === hint || rel.sourceColumn === hint || rel.targetColumn === hint,
      );
      // Without a matching name, a hint that is a table of the schema names the
      // table the relation goes through or points at (`files!touched_files`):
      // an intermediate table selects the keys that reach the target, while a
      // table hinting itself (`touched_files` → `files`) selects the one key
      // that does.
      const fallback =
        viaTableName !== undefined && viaTableName !== alias
          ? plainRelations.filter((rel) => rel.targetTable === alias)
          : junction;
      const matched: RelationReference[] =
        named !== undefined
          ? [{ meta: named, forward: table.forward.includes(named) }]
          : fallback.map((meta) => ({ meta, forward: table.forward.includes(meta) }));
      if (matched.length === 0) hintsMatched = false;
      candidates.push(...matched);
    }

    if (!hintsMatched || candidates.length === 0) {
      throw new AnygrestError(
        400,
        'PGRST200',
        `Could not find a relationship between '${table.name}' and '${alias}' in the schema cache`,
        null,
        `No relation between '${table.name}' and '${alias}' matches the hint '${hints.join('!')}'`,
      );
    }

    const unique = candidates.filter(
      (candidate, index) =>
        candidates.findIndex(
          (other) =>
            other.meta.name === candidate.meta.name && other.meta.sourceTable === candidate.meta.sourceTable,
        ) === index,
    );
    if (unique.length === 1) return unique[0];
    throw new AnygrestError(
      400,
      'PGRST200',
      `Could not find a relationship between '${table.name}' and '${alias}' in the schema cache`,
      null,
      unique.length > 1
        ? `More than one relationship matches the hint '${hints.join('!')}' for '${embed ?? alias}'`
        : `No relation between '${table.name}' and '${alias}' matches the hint '${hints.join('!')}'`,
    );
  }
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

export async function introspectSchema(db: Knex, dialect: Dialect, options: IntrospectOptions = {}): Promise<SchemaCache> {
  const format = typeof dialect === 'string' ? dialect : (dialect as { dialect: Dialect }).dialect;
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

  for (const rows of relations.values()) {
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
      name: String(first.name ?? ''),
      sourceTable: source.name,
      sourceColumn: sourceColumn.name,
      targetTable: target.name,
      targetColumn: String(first.targetColumn),
      cardinality: isToOne ? 'one' : 'many',
      columns: rows.map((fk) => ({
        column: String(fk.sourceColumn),
        foreignColumn: String(fk.targetColumn),
      })),
    };
    source.forward.push(relation);
    target.reverse.push(relation);
  }

  addManyToManyRelations(tables);

  // Every engine with stored routines exposes them at `/rpc`; SQLite has none.
  const wantsFunctions = options.functions ?? dialect !== 'sqlite';
  const functions = wantsFunctions ? await readFunctions(db, dialect, options) : new Map<string, FunctionMeta[]>();

  // A set-returning function reports its type name; when that type is one of
  // the exposed tables the result can be selected like an entity.
  for (const candidates of functions.values()) {
    for (const candidate of candidates) {
      const target = tables.get(candidate.returnType);
      if (target && candidate.composite) candidate.returnType = target.name;
    }
  }

  const dialectName = typeof dialect === 'string' ? dialect : (dialect as { dialect: Dialect }).dialect;
  return new SchemaCache(
    db,
    dialect,
    tables,
    functions,
    servedSchema(dialect, options),
    raw.representations,
    dialectName,
    raw.mediaHandlers ?? INITIAL_MEDIA_HANDLERS,
  );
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

function isForwardReference(table: TableMeta, meta: RelationMeta, alias: string): boolean {
  const relation = meta.junction !== undefined ? meta.junction : undefined;
  if (!relation) return table.forward.includes(meta);
  // The pair is listed on both tables with the same `sourceTable`; the side the
  // relation starts from is the table whose foreign keys are its source ones.
  if (meta.sourceTable !== table.name) return table.forward.includes(meta);
  return meta.targetTable === alias;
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
    allArgumentTypes: unknown;
    argumentModes: unknown;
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
    if (rawNames.some((raw, index) => raw !== null && raw !== names[index])) {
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
  const columnsByFunction = new Map<string, Array<{ name: string | null; type: string }>>();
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
        meta.tableColumns = tableColumns;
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
 * The `RETURNS TABLE(...)` columns of a function: the `t` (and `b`, for an
 * `INOUT`) modes of `proargmodes`, paired with `proallargtypes`. `allargtypes`
 * covers the input arguments too, so the two arrays line up by index.
 */
function tableColumnsOf(row: {
  argumentModes: unknown;
  allArgumentTypes: unknown;
  allArgumentNames?: unknown;
}): Array<{ name: string | null; type: string }> {
  const modes = toArray(row.argumentModes);
  const all = toArray(row.allArgumentTypes);
  const names = toArray(row.allArgumentNames ?? []);
  if (modes.length === 0 || all.length === 0) return [];
  const columns: Array<{ name: string | null; type: string }> = [];
  for (let index = 0; index < modes.length && index < all.length; index++) {
    const mode = String(modes[index]);
    if (mode !== 't' && mode !== 'o' && mode !== 'b') continue;
    const columnName = names[index];
    columns.push({ name: columnName ? String(columnName) : null, type: String(all[index]) });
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
const PG_FUNCTIONS_SQL = `
  SELECT p.proname AS "name",
         p.proargnames AS "allArgumentNamesRaw",
         ARRAY(SELECT x FROM unnest(p.proargnames) WITH ORDINALITY AS t(x, i) WHERE x IS NOT NULL ORDER BY i) AS "argumentNames",
         ARRAY(SELECT format_type(t, NULL) FROM unnest(p.proargtypes::oid[]) t) AS "argumentTypes",
         ARRAY(SELECT format_type(t, NULL) FROM unnest(COALESCE(p.proallargtypes, p.proargtypes::oid[])) t) AS "allArgumentTypes",
         COALESCE(p.proargmodes::text[], ARRAY[]::text[]) AS "argumentModes",
         COALESCE(p.proargnames::text[], ARRAY[]::text[]) AS "allArgumentNames",
         p.prorettype AS "returnTypeOid",
         format_type(p.prorettype, NULL) AS "returnType",
         p.proretset AS "setReturning",
         p.prorettype = 'pg_catalog.record'::regtype AS "returnsRecord",
         COALESCE(p.proargmodes::text[], ARRAY[]::text[]) && ARRAY['o', 'b']::text[] AS "outParam",
         ((p.prorettype IN (SELECT oid FROM pg_type WHERE typtype IN ('c', 'p'))
           AND p.prorettype <> 'pg_catalog.record'::regtype)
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
  ORDER BY p.proname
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
  sourceTable: string;
  sourceColumn: string;
  targetTable: string;
  targetColumn: string;
}

/** The source- or target-side columns of a foreign key, in key order. */
function foreignKeyColumns(name: string, foreignKeys: readonly ForeignKeyRow[], side: 'sourceColumn' | 'targetColumn'): string[] {
  return foreignKeys
    .filter((fk) => fk.name === name)
    .map((fk) => String(fk[side] ?? ''))
    .filter((column) => column !== '');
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
    junction.name !== relation.sourceTable &&
    relation.sourceTable === junction.name &&
    junction.forward.some((key) => key.name === relation.name && key.targetTable === relation.targetTable)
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
  return same(table.columns.filter((column) => column.isUnique).map((column) => column.name));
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
function addManyToManyRelations(tables: Map<string, TableMeta>): void {
  // Every foreign-key relation, before any many-to-many one is added — this is
  // upstream's `rels` argument, a list it never appends to.
  const foreignKeys: RelationMeta[] = [];
  for (const table of tables.values()) {
    // PostgREST only looks at tables: relations come from `pg_constraint`.
    if (table.kind && table.kind !== 'table') continue;
    foreignKeys.push(...table.forward);
  }

  // `indexedRels = HM.fromListWith (<>) $ fmap (relTable &&& pure) rels`.
  const byTable = new Map<string, RelationMeta[]>();
  for (const relation of foreignKeys) {
    const existing = byTable.get(relation.sourceTable);
    if (existing) existing.push(relation);
    else byTable.set(relation.sourceTable, [relation]);
  }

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
    for (const second of byTable.get(junction.name) ?? []) {
      // `cons1 /= cons2`: two distinct constraints, never one paired with itself.
      if (second.name === first.name) continue;
      if (!inPrimaryKey(second)) continue;
      const source = tables.get(second.targetTable);
      const target = tables.get(first.targetTable);
      if (!source || !target) continue;
      added.push({
        source,
        target,
        relation: {
          name: junction.name,
          sourceTable: source.name,
          sourceColumn: second.sourceColumn,
          targetTable: target.name,
          targetColumn: first.sourceColumn,
          cardinality: 'many',
          junction: {
            table: junction.name,
            sourceName: second.name,
            targetName: first.name,
            sourceColumns: relationPairs(second),
            targetColumns: relationPairs(first),
            sourcePairs: relationPairs(second),
            targetPairs: relationPairs(first),
          },
        },
      });
    }
  }

  // Applied only once every pair is known, so no lookup above can see them.
  for (const { source, target, relation } of added) {
    source.forward.push(relation);
    target.reverse.push(relation);
  }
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
  /** MySQL: no aggregates as media handlers, so this stays unset. */
  mediaHandlers?: MediaHandlerMeta[];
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
  const fold = (name: string): string => name.toLowerCase();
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
      return readMssqlSchema(db);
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
  ORDER BY con.conname, k.ord
`;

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
 * The schema is written into the SQL rather than bound: knex' client-side
 * formatter miscounts placeholders in a query that begins with `WITH`, and the
 * driver's own parser then rejects the statement.
 */
const PG_MEDIA_HANDLERS_SQL = (schema: string): string => `
  WITH schema_oids AS (
    SELECT oid FROM pg_namespace WHERE nspname = '${schema.replace(/'/g, "''")}'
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
  // CockroachDB does not implement every `pg_aggregate` column this reads; a
  // failed read there leaves the builtin handlers alone, not the whole cache.
  let mediaHandlers: MediaHandlerMeta[] = [...INITIAL_MEDIA_HANDLERS];
  try {
    // A custom handler replaces the initial one of its media type.
    mediaHandlers = mergeMediaHandlers(
      INITIAL_MEDIA_HANDLERS,
      (await queryRows<Record<string, unknown>>(db, PG_MEDIA_HANDLERS_SQL(schema))).map(mediaHandlerOf),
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

async function readMysqlSchema(db: Knex): Promise<RawSchema> {
  const columnRows = await queryRows<ColumnInfoRow>(db, MYSQL_COLUMNS_WITH_VIEWS_SQL);
  const fkRows = await queryRows<ForeignKeyRow>(db, MYSQL_FK_SQL);
  const relations = await readCatalogue(db, 'mysql', '');
  return buildRawSchema(normalizeMysqlBooleans(columnRows), fkRows, relations);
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
    relations.set(row.name.toLowerCase(), relationCapabilities(row));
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
        isGenerated: isPrimaryKey && /integer/i.test(String(row.type ?? '')) && row.pk === 1,
        isPrimaryKey,
        isUnique: isPrimaryKey || uniqueColumns.has(name),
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
`;

async function readMssqlSchema(db: Knex): Promise<RawSchema> {
  const catalog = viewCatalog('mssql');
  // `sys.objects` (U + V) already spans tables and views, so the view-aware
  // column query replaces the table-only one.
  const columnRows = await queryRows<ColumnInfoRow>(db, catalog?.columnsSql ?? MSSQL_COLUMNS_SQL);
  const fkRows = await queryRows<ForeignKeyRow>(db, MSSQL_FK_SQL);
  const relations = await readCatalogue(db, 'mssql', '');
  return buildRawSchema(
    columnRows.map((row) => ({ ...row, ...normalizeBooleans(row) })),
    fkRows,
    relations,
  );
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
  WHERE a.constraint_type = 'R' AND a.owner = ${ORACLE_SCOPE}
    AND NOT EXISTS (
      SELECT 1 FROM all_views v
      WHERE v.owner = a.owner AND v.view_name = a.table_name
    )
`;

async function readOracleSchema(db: Knex, schema = ''): Promise<RawSchema> {
  // Oracle stores unquoted identifiers upper-case.
  const scope = schema.toUpperCase();
  const columnsSql = viewCatalog('oracle')?.columnsSql ?? ORACLE_COLUMNS_SQL;
  const columnRows = await queryRows<ColumnInfoRow & { targetConstraint?: string }>(db, columnsSql, [scope]);
  const fkRows = await queryRows<ForeignKeyRow & { targetConstraint?: string }>(db, ORACLE_FK_SQL, [scope]);
  const relations = await readCatalogue(db, 'oracle', scope);

  // The unique index lookup is separate so the main query stays cheap.
  const uniqueRows = await queryRows<{ table: string; name: string }>(
    db,
    `SELECT t.table_name AS "table", t.column_name AS "name"
     FROM all_tab_columns t
     WHERE t.owner = ${ORACLE_SCOPE} AND EXISTS (
       SELECT 1
       FROM all_constraints c
       JOIN all_cons_columns cc ON cc.owner = c.owner AND cc.constraint_name = c.constraint_name AND cc.table_name = c.table_name
       WHERE c.constraint_type = 'U'
         AND cc.table_name = t.table_name
         AND cc.column_name = t.column_name
     )`,
    [scope],
  );
  const unique = new Set(uniqueRows.map((row) => `${row.table}.${row.name}`));

  return buildRawSchema(
    columnRows.map((row) => ({
      ...row,
      ...normalizeBooleans(row),
      isUnique: unique.has(`${row.table}.${row.name}`),
    })),
    fkRows,
    relations,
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
  mediaHandlers: MediaHandlerMeta[] = [],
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
