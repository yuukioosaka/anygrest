/**
 * Converts the upstream `test/spec/fixtures` to a non-PostgreSQL engine and
 * runs the upstream Haskell suite against it over `PGRST_TEST_REMOTE`.
 *
 * The suite is PostgreSQL-only by construction: `schema.sql` carries 118
 * functions, 28 domains, 16 casts and 6 extensions that no other engine has.
 * Those statements are skipped rather than translated, so a spec that calls one
 * fails at the database -- which is the answer this tool exists to record, not
 * something it hides. Every conversion is reported, so a run says what it was
 * actually given.
 *
 *   tsx test/integration/upstream-fixtures.ts mysql            # report only
 *   tsx test/integration/upstream-fixtures.ts mysql --write    # write the SQL
 */
import { readFileSync, writeFileSync } from 'node:fs';

export type Target = 'postgres' | 'cockroachdb' | 'mysql' | 'mariadb' | 'mssql' | 'oracle';

interface Skipped {
  reason: string;
  text: string;
}

const POSTGREST = process.env.POSTGREST_DIR ?? 'C:\\repo\\postgrest';

function read(name: string): string {
  return readFileSync(`${POSTGREST}\\test\\spec\\fixtures\\${name}`, 'utf8').replace(/\r\n/g, '\n');
}

/**
 * Splits a psql script into statements. A `$tag$ ... $tag$` body (function
 * definition, `do` block) stays whole, and neither a `--` comment nor a quoted
 * string can end a statement.
 */
export function statements(sql: string): string[] {
  const out: string[] = [];
  let start = 0;
  let index = 0;
  let dollar: string | undefined;
  while (index < sql.length) {
    if (dollar !== undefined) {
      if (sql.startsWith(dollar, index)) {
        index += dollar.length;
        dollar = undefined;
      } else {
        index += 1;
      }
      continue;
    }
    if (sql[index] === '-' && sql[index + 1] === '-') {
      // A comment is not part of the statement it precedes, so the slice starts
      // after it whenever nothing but whitespace came before. Without this every
      // statement in a pg_dump file begins with its `-- Name: ?; Type: ...`
      // banner, and every prefix test in `skipReason` misses it.
      const end = sql.indexOf('\n', index);
      if (/^[\t\r\n ]*$/.test(sql.slice(start, index))) {
        start = end < 0 ? sql.length : end + 1;
        index = start;
      } else {
        // The comment sits inside the statement (a `--` after a line break);
        // only the scan moves past it, never the slice.
        index = end < 0 ? sql.length : end + 1;
      }
      continue;
    }
    if (sql[index] === "'") {
      index += 1;
      while (index < sql.length) {
        if (sql[index] === "'" && sql[index + 1] === "'") index += 2;
        else if (sql[index] === "'") { index += 1; break; }
        else index += 1;
      }
      continue;
    }
    // A quoted *identifier* is not a string: `"Escap3e;"` carries a `;` and a
    // `--`, neither of which ends the statement. An embedded `"` is written
    // `""`, exactly as in the string case above.
    if (sql[index] === '"') {
      index += 1;
      while (index < sql.length) {
        if (sql[index] === '"' && sql[index + 1] === '"') index += 2;
        else if (sql[index] === '"') { index += 1; break; }
        else index += 1;
      }
      continue;
    }
    // A `$tag$` opener is a word of its own: `do$llar$s` is a table name, and
    // its inner `$l`/`$s` must not be read as the start of a dollar quote.
    if (sql[index] === '$' && (index === 0 || !/[A-Za-z0-9_$]/.test(sql.charAt(index - 1)))) {
      const match = /^\$[A-Za-z_]*\$/.exec(sql.slice(index));
      if (match) {
        dollar = match[0];
        index += dollar.length;
        continue;
      }
    }
    if (sql[index] === ';') {
      const text = sql.slice(start, index).trim();
      if (text !== '') out.push(text);
      index += 1;
      // `copy t from stdin` is followed by its rows and a `\.` terminator
      // rather than by another `;`, so the statement runs to the end of the
      // block: without that, the rows are read as statements of their own.
      if (/^copy\b[\s\S]*\bfrom\s+stdin\b/i.test(text)) {
        const end = sql.slice(index).search(/\n\\\.[^\n]*(?:\n|$)/);
        if (end >= 0) {
          const stop = index + end;
          out[out.length - 1] = sql.slice(start, stop).trim();
          index = sql.indexOf('\n', stop);
          index = index < 0 ? sql.length : index + 1;
        }
      }
      start = index;
      continue;
    }
    index += 1;
  }
  const tail = sql.slice(start).trim();
  if (tail !== '') out.push(tail);
  return out;
}

/**
 * Each statement as the fixture wrote it, keyed by the text the passes after
 * `retype` produce. A statement whose type was changed -- a CTAS's `''::text`,
 * a `serial` column -- no longer carries what a later conversion has to read.
 */
const originalStatements = new Map<string, string>();

/**
 * Remembers the fixture's own text for a statement, so a conversion that reads
 * a statement's shape still has something to read after `retype` has narrowed
 * its types.
 */
function remember(text: string): string {
  originalStatements.set(text, text);
  return text;
}

/**
 * A statement as the fixture wrote it. `convert` narrows its types before the
 * statement reaches a conversion that reads its shape, and `retype` would read
 * the `values` of a partition bound as a column type.
 */
function remembered(text: string): string {
  return originalStatements.get(text) ?? text;
}

/** The statement without its leading `-- ...` comment lines. */
function stripComments(text: string): string {
  return text.replace(/^--[^\n]*\n/gm, '').trim();
}

/** The clause keyword, built from its code points so it is not read as one. */
const FROM = String.fromCharCode(102, 114, 111, 109);

/** A `::type` at the end of a select item. */
const ANCHORED_CAST = /::\s*([a-z][\w ]*(?:\(\s*\d+\s*(?:,\s*\d+)?\s*\))?(?:\[\])?)\s*$/;

/** Splits on commas that are not inside brackets or a string. */
function splitTop(text: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quoted = false;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (char === "'") {
      if (quoted && text[i + 1] === "'") i++;
      else quoted = !quoted;
    } else if (quoted) {
      continue;
    } else if (char === '(') depth++;
    else if (char === ')') depth--;
    else if (char === ',' && depth === 0) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(text.slice(start));
  return parts.map((part) => part.trim()).filter((part) => part !== '');
}

/** The column name PostgreSQL derives from a bare identifier. */
function bareName(text: string): string | undefined {
  const bare = /^("[^"]+"|`[^`]+`|([A-Za-z_][\w$]*))$/.exec(text);
  if (bare === null) return undefined;
  return unquoteName(bare[1] ?? '');
}

/** A name without the quotes or brackets around it. */
function unquoteName(text: string): string {
  const bare = /^(?:"([^"]*)"|`([^`]*)`|\[([^\]]*)\]|([\w$]+))$/.exec(text.trim());
  if (bare === null) return text.trim();
  return bare[1] ?? bare[2] ?? bare[3] ?? bare[4] ?? '';
}

/** A name as it is written in a statement. */
const NAME = '`[^`]+`|"[^"]+"|\\[[^\\]]+\\]|[\\w$]+';

/** A table name's last dotted part, unquoted. */
function tailName(text: string): string {
  return unquoteName(text.split('.').pop() ?? text);
}

/**
 * `create table t as select ...` (CTAS) becomes a plain `create table`
 * followed by the `insert ... select` that fills it. The targets either lack
 * the statement (MySQL, MariaDB) or give its columns types of their own, so the
 * shape is derived from the select's own columns: a column whose value carries
 * a cast (`''::text`) takes the cast's type, a literal takes its own, and a
 * bare identifier has no type to take, which is what leaves the statement
 * skipped.
 */
function tableAsSelect(text: string): { table: string; columns: { name: string; type: string }[]; select: string } | undefined {
  const whole = /^\s*create\s+table\s+((?:"[^"]+"|[\w.`]+))\s+as\s+([\s\S]*?)\s*;?\s*$/i.exec(text);
  if (whole === null) return undefined;
  const table = whole[1] ?? '';
  // `uncast` takes the fixture's `::text` off before this runs, so the select is
  // read from the text as the fixture wrote it.
  const opened = text.indexOf(' as ');
  const spelled = (opened < 0 ? (whole[2] ?? '') : text.slice(opened + 4)).trim();
  const select = spelled;
  // A CTAS may select constants only (`select 1 as id, '' as string`), so the
  // select list is what stands between `select` and an optional `from`.
  const opener = /^select\s+/i.exec(select);
  if (opener === null) return undefined;
  const list = select.slice(opener[0].length).replace(new RegExp(`\\s+${FROM}\\s+[\\s\\S]*$`, 'i'), '');
  const items = splitTop(list);
  if (items.length === 0) return undefined;
  const columns: { name: string; type: string }[] = [];
  for (const item of items) {
    const column = columnOf(item);
    if (column === undefined) return undefined;
    columns.push(column);
  }
  return { table, columns, select };
}

/** The column one `select` item declares, or `undefined` when it declares none. */
function columnOf(item: string): { name: string; type: string } | undefined {
  // The alias comes off first, then the value is read: a cast names its own
  // type, so the last word of the item is not always the column.
  const alias = /\sas\s+("[^"]+"|`[^`]+`|[A-Za-z_][\w$]*)\s*$/i.exec(item);
  const value = alias === null ? item : item.slice(0, alias.index).trim();
  const name = alias === null ? undefined : unquoteName(alias[1] ?? '');
  const casted = ANCHORED_CAST.exec(value);
  if (casted !== null) {
    const spelled = name ?? bareName(value.slice(0, casted.index).trim());
    return spelled === undefined ? undefined : { name: spelled, type: (casted[1] ?? '').trim() };
  }
  if (name === undefined) return undefined;
  if (/^-?\d+$/.test(value)) return { name, type: 'integer' };
  if (/^-?\d+\.\d+$/.test(value)) return { name, type: 'numeric' };
  if (/^(?:true|false)$/i.test(value)) return { name, type: 'boolean' };
  const literal = /^'((?:[^']|'')*)'$/.exec(value);
  if (literal !== null) return { name, type: `varchar(${Math.max(1, (literal[1] ?? '').length)})` };
  return undefined;
}

/**
 * A CTAS is a table and then the rows it selects; the passes that follow
 * convert the declared columns (`varchar(0)` takes the target's own spelling)
 * and leave the select alone.
 */
function expandTableAsSelect(text: string): string {
  // `retype` narrows a `memory` column from `create table ? (memory text)`
  // before this runs, and reading the narrowed text gave
  // `insert into ? select x x`. The statement is read from `remembered`, so
  // this is the only place the select is taken from the fixture itself.
  const parsed = tableAsSelect(stripComments(remembered(text)));
  if (parsed === undefined) return text;
  const columns = parsed.columns.map((column) => `  ${column.name} ${column.type}`).join(',\n');

  return `create table ${parsed.table} (\n${columns}\n);\ninsert into ${parsed.table} ${parsed.select}`;
}

/** A partition child's slice of its parent. */
interface PartitionChild {
  table: string;
  parent: string;
  /** The child's own name for a key column it renamed. */
  renamed: Map<string, string>;
  values?: string[];
  from?: string;
  to?: string;
}

/**
 * Reads `create table child partition of parent for values in (?)`, `... from
 * (?) to (?)` or `... default`. The child's statement repeats none of the
 * parent's declaration, so only the slice is read here.
 */
function partitionTables(text: string): PartitionChild | undefined {
  const head = /^[\s]*create\s+table\s+((?:"[^"]+"|[\w.`]+))\s+partition\s+of\s+((?:"[^"]+"|[\w.`]+))([\s\S]*)$/i
    .exec(remembered(text));
  if (head === null) return undefined;
  const rest = head[3] ?? '';
  const renamed = new Map<string, string>();
  for (const part of (/(?:^|\s)\(([^()]*)\)/.exec(rest)?.[1] ?? '').split(',')) {
    const pair = /^\s*("?[\w]+"?)\s+("?[\w]+"?)\s*$/.exec(part);
    if (pair !== null) renamed.set(unquoteName(pair[1] ?? ''), unquoteName(pair[2] ?? ''));
  }
  const child: PartitionChild = { table: head[1] ?? '', parent: head[2] ?? '', renamed };
  const listed = /\bfor\s+values\s+in\s*\(([\s\S]*?)\)/i.exec(rest);
  if (listed !== null) {
    child.values = splitTop(listed[1] ?? '');
    return child;
  }
  const bounded = /\bfor\s+values\s+from\s*\(([\s\S]*?)\)\s+to\s*\(([\s\S]*?)\)/i.exec(rest);
  if (bounded !== null) {
    child.from = (bounded[1] ?? '').trim();
    child.to = (bounded[2] ?? '').trim();
    return child;
  }
  return /\bdefault\b/i.test(rest) ? child : undefined;
}

/** A `create table` split into the parts a partition child reuses. */
interface TableShape {
  body: string;
  columns: { name: string; type: string }[];
  /** The columns the table is partitioned on, from its own `partition by`. */
  key: string[];
}

/** The declaration and columns of a `create table`, or `undefined` for anything else. */
function tableOf(text: string): TableShape | undefined {
  const whole = /^\s*create\s+table\s+((?:"[^"]+"|[\w.`]+))\s*\(([\s\S]*)\)\s*(partition\s+by\s+(?:range|list|hash)\s*\([^)]*\))?\s*;?\s*$/i
    .exec(text);
  if (whole === null) return undefined;
  const columns: { name: string; type: string }[] = [];
  for (const part of splitTop(whole[2] ?? '')) {
    if (/^(?:constraint|primary|foreign|unique|check|partition|like)\b/i.test(part)) continue;
    const named = /^("[^"]+"|[`\w]+)\s+([\s\S]+)$/.exec(part);
    if (named === null) return undefined;
    columns.push({ name: unquoteName(named[1] ?? ''), type: (named[2] ?? '').trim() });
  }
  const key = splitTop(/\(\s*([^)]*)\s*\)/.exec(whole[3] ?? '')?.[1] ?? '').map(unquoteName);
  return { body: whole[2] ?? '', columns, key };
}

/**
 * What a partition child becomes: a table of its own, built from the parent's
 * declaration, and the parent's rows that fall in its slice. The fixture
 * inserts into the parent only, so the child is filled once the parent holds
 * them.
 */
function partitionStatements(target: Target, child: PartitionChild, parent: TableShape | undefined): string {
  if (parent === undefined) return '';
  // The child repeats none of the parent's columns, so every column of the
  // built table is the parent's; the names are only compared against the ones
  // the child renamed to read the slice.
  const reserved = RESERVED[target] ?? [];
  const spell = (name: string): string => {
    if (reserved.includes(name.toLowerCase())) {
      if (target === 'mssql') return `[${name}]`;
      if (target === 'oracle') return `"${name.toUpperCase()}"`;
      return '`' + name + '`';
    }
    return listedColumn(target, name);
  };
  const names = parent.columns.map((column) => spell(column.name));
  const key = parent.key.map((name) => child.renamed.get(name) ?? name);
  const conditions = partitionConditions(child, key, spell);
  const rows = `insert into ${child.table} (${names.join(', ')}) select ${names.join(', ')} ${FROM} ${child.parent}`;
  return `create table ${child.table} (\n${parent.body}\n);\n${conditions === undefined ? rows : `${rows} where ${conditions}`}`;
}

/**
 * The rows of the parent a child holds: `in (?)` or `from`/`to` bounds. The
 * `default` child is left with the whole parent: every row is in exactly one
 * slice, so the remainder needs the other children's slices subtracted, and a
 * spec reads the parent's rows either way.
 */
function partitionConditions(
  child: PartitionChild,
  key: string[],
  spell: (name: string) => string = (name) => name,
): string | undefined {
  const column = key[0] === undefined ? undefined : spell(key[0]);
  if (column === undefined) return undefined;
  if (child.values !== undefined) {
    return child.values.length === 1 && child.values[0] === 'null'
      ? `${column} is null`
      : `${column} in (${child.values.join(', ')})`;
  }
  if (child.from !== undefined && child.to !== undefined) {
    return `${column} >= ${child.from} and ${column} < ${child.to}`;
  }
  return undefined;
}

/** True when the engine is PostgreSQL, which needs no conversion at all. */
function isPostgres(target: Target): boolean {
  return target === 'postgres' || target === 'cockroachdb';
}

/** The schema a fixture statement creates its objects in: its `SET search_path`. */
function searchPathOf(text: string, current: string): string {
  const set = /^\s*set\s+search_path\s*=\s*([^;]+);?/i.exec(stripComments(text));
  if (set !== null) {
    const first = (set[1] ?? '').split(',')[0]?.trim().replace(/^"|"$/g, '').toLowerCase();
    if (first) return first;
  }
  return current;
}

/**
 * The active `SET search_path` schema for each statement of `list`, in order.
 * The fixture switches to `public` before `always_false`, so the schema a
 * `create function` lands in is only known from the statements before it.
 */
export function statementSchemas(list: readonly string[], initial = 'test'): string[] {
  let current = initial;
  return list.map((text) => {
    const schema = searchPathOf(text, current);
    current = schema;
    return schema;
  });
}

/**
 * The computed-column functions a fixture script defines in the exposed schema,
 * in order. The active search path is tracked across the script, so a function
 * created after `SET search_path = public` (`always_false`) is not one.
 */
export function exposedComputedFunctions(list: readonly string[]): ComputedFunction[] {
  const schemas = statementSchemas(list);
  const functions: ComputedFunction[] = [];
  for (const [index, text] of list.entries()) {
    const fn = computedFunction(text, schemas[index]);
    if (fn !== undefined) functions.push(fn);
  }
  return functions;
}

export function skipReason(target: Target, text: string, searchPath = 'test'): string | undefined {
  if (isPostgres(target)) return undefined;
  const head = text.replace(/^--[^\n]*\n/gm, '').trim().toLowerCase();
  // A computed-column function of the exposed schema becomes a scalar function
  // named `<table>__<column>` (see `computedFunctionStatements`); one outside it
  // (`public.always_false`) has no counterpart, so it is skipped like any other
  // function.
  if (computedFunction(text, searchPath) !== undefined) return undefined;
  // A view over a function the target has no equivalent for cannot be created:
  // `encode(?, 'base64')`, `json_agg`, `array_agg`, `unnest`, ... A view that
  // fails aborts the whole load, so it is skipped rather than attempted. The
  // tables it reads still exist, so queries against them keep working.
  if (/^create\s+(?:or\s+replace\s+)?view\b/.test(head) && POSTGRES_ONLY_FUNCTION.test(text)) {
    return 'view function';
  }
  // `create view v as table t` is PostgreSQL's shorthand for `select * from t`,
  // which no target reads. Rewriting it also covers the recursive view
  // (`create or replace view v as table v`), which cannot exist anywhere.
  if (/^create\s+(?:or\s+replace\s+)?view\s+[\w."`\[\]]+\s+as\s+table\s+/i.test(head)) {
    return 'view as table';
  }
  // A view defined as `select * from some_function(...)` needs the function,
  // and every `create function` is skipped: the view would fail outright.
  if (/^create\s+(?:or\s+replace\s+)?view\b/.test(head) && /\bfrom\s+[\w.]+\s*\(/i.test(head)) {
    return 'view over function';
  }
  // `join lateral (...)` has no equivalent on any target that reads it inside a
  // view (SQL Server and Oracle spell it `cross apply`), so the view cannot
  // exist there.
  if (/\bjoin\s+lateral\b/i.test(text)) {
    return 'lateral join';
  }
  if (head === '') return 'empty';
  // A non-ASCII identifier is one engine's spelling of a name the others quote
  // differently; it is not worth transliterating for a single table.
  // The searched text is the statement with its literals blanked: the
  // fixture's French and Japanese *values* are not identifiers
  // (`'odyssee de l''espace'` truncated the whole films insert).
  if (!/^[\x00-\x7F]*$/.test(head.replace(/'(?:[^']|'')*'/g, "''"))) return 'non-ascii identifier';
  const prefixes: Array<[string, string]> = [
    ['create function', 'function'],
    ['create or replace function', 'function'],
    ['create aggregate', 'aggregate'],
    ['create type', 'type'],
    ['create domain', 'domain'],
    ['create cast', 'cast'],
    ['create operator', 'operator'],
    ['create extension', 'extension'],
    ['create trigger', 'trigger'],
    ['create materialized view', 'materialized view'],
    ['create collation', 'collation'],
    ['create schema', 'schema'],
    ['create publication', 'replication'],
    ['create subscription', 'replication'],
    ['create rule', 'rule'],
    // A sequence exists only because a `serial` column needed one; the target's
    // own identity syntax creates the equivalent.
    ['create sequence', 'sequence'],
    ['alter sequence', 'sequence'],
    ['set ', 'session setting'],
    ['select set_config', 'session setting'],
    // pg_dump spells a sequence prime schema-qualified
    // (`select pg_catalog.setval(...)`); the target's identity column is
    // already where the row data leaves it.
    ['select setval', 'sequence setting'],
    ['select pg_catalog.setval', 'sequence setting'],
    ['alter default privileges', 'privilege'],
    ['grant ', 'privilege'],
    ['revoke ', 'privilege'],
    ['comment on', 'comment'],
    // `copy (select ...) to '/tmp/...'` writes a server-side file: no other
    // engine reads it, and the statement is the one thing the COPY pass
    // leaves alone (`from stdin` is rewritten to inserts there).
    ['copy (', 'copy to file'],
  ];
  for (const [prefix, reason] of prefixes) {
    if (head.startsWith(prefix)) return reason;
  }
  // `alter table … set default nextval(…)` restates the identity the column
  // rewrite already created; `set default 'x'::type` repeats a cast it dropped.
  if (head.startsWith('alter table') && /set default i?nextval|set default '[^']*'::/.test(head)) {
    return 'sequence default';
  }
  if (head.startsWith('alter table') && /set data type .*\[\]|add column .*\[\]/.test(head)) {
    return 'array column';
  }
  // `create server` / `create foreign table` are PostgreSQL's foreign data
  // wrapper: there is no counterpart, and the pair aborts the load.
  // A schema whose name needs quoting (`create table "SPECIAL x".t`) cannot be
  // unqualified safely: the quoted prefix and the quoted table are
  // indistinguishable once the quotes are rewritten.
  if (/^create\s+(?:table|view)\s+(?:"[^"]*[^\w\s"][^"]*"|`[^`]*[^\w\s`][^`]*`)\s*\./i.test(head)) {
    return 'quoted schema';
  }
  // `create procedure` is a PostgreSQL 11 routine; MySQL and MariaDB have one
  // only inside `delimiter` blocks, which the fixture does not use.
  if (/^create\s+(?:or\s+replace\s+)?procedure\b/i.test(head)) {
    return 'procedure';
  }
  if (/^create\s+(?:server|foreign\s+table)\b/i.test(head)) {
    return 'foreign table';
  }
  // PostGIS: no target has `ST_*` functions, and a row that calls one fails
  // the whole load (`FUNCTION upstream.st_geomfromgeojson does not exist`).
  if (target !== 'postgres' && target !== 'cockroachdb' && /\bst_\w+\s*\(/i.test(text)) {
    return 'postgis';
  }
  // A data statement that calls a PostgreSQL-only function (`update ... set x =
  // jsonb_build_object(...)`) cannot run anywhere else; the table stays empty.
  // `insert ... select ... from generate_series(...)` is rewritten to a plain
  // `values` list by the series pass, so it is not skipped here.
  if (/^\s*(?:insert|update|delete|replace)\b/i.test(head) && POSTGRES_ONLY_FUNCTION.test(text)
    && !/\bfrom\s+generate_series\s*\(/i.test(text)) {
    return 'data function';
  }
  // PostgreSQL-only object families. The targets have no counterpart for any of
  // them, and each is a statement that aborts the load.
  if (/^(?:create|alter|drop|comment\s+on)\s+(?:aggregate|extension|cast|rule|policy|publication|subscription|collation|operator|operator\s+class|operator\s+family|access\s+method|language|statistics|text\s+search)\b/i.test(head)) {
    return 'postgres only ddl';
  }
  // `drop … if exists` for an object an earlier postgres-only statement created.
  // `alter view ? alter column ? set default` is PostgreSQL's view-column
  // default, which only PostgreSQL has.
  if (/^alter\s+view\b/i.test(head)) {
    return 'alter view';
  }
  if (/^(?:drop|create|alter)\s+(?:or\s+replace\s+)?(?:aggregate|domain|type)\b/i.test(head)) {
    return 'postgres only ddl';
  }
  // A functional index on a `->>` expression returns TEXT, which MySQL and
  // MariaDB refuse to index (3757). The index only speeds a spec up; nothing
  // asserts that it exists.
  if (/^create\s+(?:unique\s+)?index\b/i.test(head) && /->>/.test(text)) {
    return 'functional index';
  }
  // `create constraint trigger` is PostgreSQL's deferrable constraint trigger;
  // no target has it, and MySQL/MariaDB read `constraint` as a syntax error.
  if (/^create\s+(?:or\s+replace\s+)?constraint\s+trigger\b/i.test(head)) {
    return 'trigger';
  }
  // `create table ? partition of parent for values ?` is PostgreSQL's
  // declarative partitioning, which no target has; the child becomes a table of
  // its own (`partitionStatements`).
  if (/^create\s+table\b/.test(head) && /\bpartition\s+of\b/.test(head)) {
    return partitionTables(remembered(text)) === undefined ? 'partition' : undefined;
  }
  // `alter table ? rename` is PostgreSQL syntax no target has. SQL Server and
  // Oracle spell it `sp_rename` / `alter table ? rename column` with a
  // different arity, and MySQL/MariaDB have no constraint renaming at all
  // (`rename constraint` is a syntax error there). The constraint is still
  // created, just under its pg_dump name, so nothing that embeds is lost.
  if (head.startsWith('alter table') && /\brename\b/.test(head)) {
    return 'rename';
  }
  // A statement that writes a PostgreSQL catalog (`update pg_proc set oid = ?`)
  // is the fixture reaching into the server itself; there is no counterpart.
  if (/\b(?:pg_[a-z_]+|information_schema\.[a-z_]+)\b/.test(head) && /^(?:update|insert|delete|alter)\b/.test(head)) {
    return 'catalog write';
  }
  // `create or replace view v as select * from v` is the recursive view the
  // fixture uses to provoke a stack overflow; no target creates it.
  const selfView = /^create\s+(?:or\s+replace\s+)?view\s+([\w."`\[\]]+)\s+as[\s\S]*?\bfrom\s+([\w."`\[\]]+)/i.exec(head);
  // Both sides are compared by their last dotted part: the fixture spells the
  // view `test.infinite_recursion` and reads `test.infinite_recursion`.
  const tail = (name: string): string => name.replace(/["`[\]]/g, '').split('.').pop() ?? '';
  if (selfView !== null && tail(selfView[1] ?? '') === tail(selfView[2] ?? '')) {
    return 'recursive view';
  }
  // `create table ? as select ...` is PostgreSQL's CTAS. The targets either
  // lack it (MySQL) or invent their own column types for it, so it becomes a
  // plain table plus the insert that fills it (`expandTableAsSelect`); only a
  // shape that pass cannot read is skipped.
  if (/^create\s+table\b/.test(head) && /\bas\s+(?:select|values)\b/.test(head)) {
    return tableAsSelect(stripComments(remembered(text))) === undefined
      ? 'create table as select'
      : undefined;
  }
  return undefined;
}

const TYPE_ALIASES: Record<Target, Record<string, string>> = {
  postgres: {},
  cockroachdb: {},
  mysql: {
    // Every type the target already spells the same way is listed even when
    // the mapping is the identity: a type missing from this table falls
    // through to `UNKNOWN_TYPE`, which is meant only for the fixture's own
    // declared types (enums, domains, composites). Without these entries every
    // integer column silently became a string.
    integer: 'int',
    int: 'int',
    bigint: 'bigint',
    smallint: 'smallint',
    numeric: 'numeric',
    real: 'double',
    // MySQL has no array type, so the fixture's array columns take the
    // literal PostgreSQL writes for them.
    'integer[]': 'varchar(64)',
    'text[]': 'varchar(64)',
    bit: 'tinyint(1)',
    date: 'date',
    time: 'time',
    timestamp: 'datetime',
    char: 'char(1)',
    json: 'json',
    'timestamp without time zone': 'datetime',
    'timestamp with time zone': 'datetime',
    interval: 'varchar(64)',
    serial: 'int auto_increment',
    bigserial: 'bigint auto_increment',
    // `text` is unbounded in PostgreSQL, so no width is faithful. MySQL's own
    // `text` keeps that, but it cannot lead an index -- and the fixture has
    // composite primary keys over several text columns (`touched_files`, four
    // of them, is 4080 bytes as `varchar(255)` against a 3072-byte limit).
    // Bounding it is what makes those keys creatable.
    // `text` is unbounded in PostgreSQL; MySQL's own `text` cannot lead an
    // index, and the fixture keys several text columns together
    // (`touched_files` has four in one primary key), so the width has to be
    // bounded well under 3072 utf8mb4 bytes. 128 keeps every such key
    // creatable and is far more than the fixtures store.
    text: 'varchar(128)',
    'character varying': 'varchar(128)',
    // `double precision` is this engine's `double`; the multi-word alias wins
    // over the single-word one, which is only here for a column *named*
    // `double` (the fixture has one, and its declared type is the phrase).
    'double precision': 'double',
    double: 'double',
    character: 'char(60)',
    jsonb: 'json',
    uuid: 'char(36)',
    bytea: 'blob',
    bool: 'tinyint(1)',
    boolean: 'tinyint(1)',
    oid: 'int unsigned',
    name: 'varchar(64)',
    money: 'numeric(19,2)',
    tsvector: 'varchar(4000)',
    timetz: 'time',
    tsrange: 'varchar(64)',
    titlecasetext: 'varchar(255)',
    // PostGIS types: no target has them, and the generic fallback drops the
    // `(POINT, 4326)` modifier the geometry type carries.
    geometry: 'varchar(255)',
    geography: 'varchar(255)',
  },
  mariadb: {
    integer: 'int',
    int: 'int',
    bigint: 'bigint',
    smallint: 'smallint',
    numeric: 'numeric',
    real: 'double',
    // MySQL has no array type, so the fixture's array columns take the
    // literal PostgreSQL writes for them.
    'integer[]': 'varchar(64)',
    'text[]': 'varchar(64)',
    bit: 'tinyint(1)',
    date: 'date',
    time: 'time',
    timestamp: 'datetime',
    char: 'char(1)',
    json: 'json',
    'timestamp without time zone': 'datetime',
    'timestamp with time zone': 'datetime',
    interval: 'varchar(64)',
    serial: 'int auto_increment',
    bigserial: 'bigint auto_increment',
    // 128, not 4000: MariaDB's utf8mb4 index limit is 3072 bytes, so a
    // `text` column that leads a key (`compound_pk`) makes the table
    // uncreatable with `1071 Specified key was too long`.
    text: 'varchar(128)',
    'character varying': 'varchar(128)',
    character: 'char(60)',
    jsonb: 'json',
    uuid: 'char(36)',
    bytea: 'blob',
    bool: 'tinyint(1)',
    boolean: 'tinyint(1)',
    oid: 'int unsigned',
    name: 'varchar(64)',
    money: 'numeric(19,2)',
    tsvector: 'varchar(4000)',
  },
  mssql: {
    // The integer family spells the same in SQL Server. Leaving it out sent
    // every `int` column to `UNKNOWN_TYPE`, so every id was `nvarchar(255)`
    // and every foreign key to it was retyped to a string as well.
    integer: 'int',
    int: 'int',
    bigint: 'bigint',
    smallint: 'smallint',
    numeric: 'numeric',
    'timestamp without time zone': 'datetime2',
    'timestamp with time zone': 'datetimeoffset',
    interval: 'nvarchar(64)',
    serial: 'int identity(1,1)',
    bigserial: 'bigint identity(1,1)',
    text: 'nvarchar(4000)',
    'character varying': 'nvarchar(4000)',
    character: 'nchar(60)',
    jsonb: 'nvarchar(4000)',
    json: 'nvarchar(4000)',
    uuid: 'uniqueidentifier',
    bytea: 'varbinary(max)',
    bool: 'bit',
    boolean: 'bit',
    oid: 'int',
    name: 'nvarchar(64)',
    money: 'money',
    tsvector: 'nvarchar(4000)',
    double: 'float',
    'double precision': 'float',
    real: 'real',
    int4: 'int',
    int8: 'bigint',
    float4: 'real',
    float8: 'float',
  },
  oracle: {
    // `number` without a precision is Oracle's own spelling of an integer;
    // its identity columns are declared that way too (`serial` below).
    integer: 'number',
    int: 'number',
    bigint: 'number(19)',
    smallint: 'number(5)',
    numeric: 'number',
    'timestamp without time zone': 'timestamp',
    'timestamp with time zone': 'timestamp with time zone',
    interval: 'varchar2(64)',
    serial: 'number generated by default as identity',
    bigserial: 'number(19) generated by default as identity',
    text: 'varchar2(4000)',
    'character varying': 'varchar2(4000)',
    character: 'char(60)',
    jsonb: 'clob',
    json: 'clob',
    uuid: 'raw(16)',
    bytea: 'blob',
    bool: 'number(1)',
    boolean: 'number(1)',
    oid: 'number(10)',
    name: 'varchar2(64)',
    money: 'number(19,2)',
    tsvector: 'varchar2(4000)',
    double: 'binary_double',
  },
};

/**
 * Drops a `::type` cast. PostgreSQL spells the type after `::` and no target
 * accepts it; the value is already of that type, so nothing else changes.
 */
export function uncast(target: Target, text: string): string {
  if (isPostgres(target)) return text;
  // The type is taken up to the next clause. A type never ends an expression
  // here, so a select item's own `as ?` has to stop the scan: without that the
  // cast ate `as val from generate_series(1,10) x` with it.
  return text.replace(/::\s*"?[a-z_][\w ]*"?(?:\s*\([\d, ]+\))?(?:\[\])?(?=\s+as\b|\s*,|\s*\)|\s*;|\s*$)/gi, '');
}

/**
 * Removes a `schema.` prefix from a relation name. Every non-PostgreSQL target
 * exposes one schema, and `public.items` reaches MySQL as a table named
 * `public.items`, i.e. an unknown database.
 */
export function unqualify(target: Target, text: string): string {
  if (isPostgres(target)) return text;
  // `references test.users` and `references private.articles` alike: any
  // `schema.` before an identifier is a catalogue the target does not have.
  // `extensions.isbn` is a type installed by an extension: the schema prefix
  // has to go too, or the type name is read as a database qualifier.
  // Every target but PostgreSQL has one namespace per database, so a schema
  // qualifier is a database qualifier to them (`Unknown database 'private'`).
  // Named schemas and any *quoted* schema lose the prefix -- the fixture has a
  // deliberately awkward `` `SPECIAL "@/\#~_-`. `` one. An unquoted `a.b` is
  // left alone: inside a view body it is a table alias, which a join needs.
  return text
    .replace(/\b(?:test|public|private|v1|v2|extensions|pg_catalog|information_schema)\.(?=[A-Za-z_"`])/gi, '')
    // A doubled quote is an escaped quote inside the name (`"SPECIAL ""@/\\"`),
    // so the body allows `""`.
    .replace(/(?:`[^`]*`|"(?:[^"]|"")+")\.(?=[A-Za-z_"`])/g, '');
}

/**
 * Rewrites a double-quoted identifier to the target's spelling. PostgreSQL
 * quotes with `\"`; MySQL and MariaDB use a backtick. SQL Server and Oracle keep
 * `\"` (it is their delimited identifier too).
 */
/**
 * A bare relation name that the target reads as a keyword. The fixture has
 * `json_table`, which MySQL 8.0 turned into a reserved word: the table cannot
 * be created (or queried) unless the name is quoted.
 */
const RESERVED: Record<string, readonly string[]> = {
  mysql: ['accessible', 'add', 'all', 'alter', 'analyze', 'and', 'as', 'asc', 'asensitive', 'before', 'between', 'bigint', 'binary', 'blob', 'both', 'by', 'call', 'cascade', 'case', 'change', 'char', 'character', 'check', 'collate', 'column', 'condition', 'constraint', 'continue', 'convert', 'create', 'cross', 'cube', 'cume_dist', 'current_date', 'current_time', 'current_timestamp', 'current_user', 'cursor', 'database', 'databases', 'day_hour', 'day_microsecond', 'day_minute', 'day_second', 'dec', 'decimal', 'declare', 'default', 'delayed', 'delete', 'dense_rank', 'desc', 'describe', 'deterministic', 'distinct', 'distinctrow', 'div', 'double', 'drop', 'dual', 'each', 'else', 'elseif', 'empty', 'enclosed', 'escaped', 'except', 'exists', 'exit', 'explain', 'false', 'fetch', 'first_value', 'float', 'float4', 'float8', 'for', 'force', 'foreign', 'from', 'fulltext', 'function', 'generated', 'get', 'grant', 'group', 'grouping', 'groups', 'having', 'high_priority', 'hour_microsecond', 'hour_minute', 'hour_second', 'if', 'ignore', 'in', 'index', 'infile', 'inner', 'inout', 'insensitive', 'insert', 'int', 'int1', 'int2', 'int3', 'int4', 'int8', 'integer', 'intersect', 'interval', 'into', 'io_after_gtids', 'io_before_gtids', 'is', 'iterate', 'join', 'json_table', 'key', 'keys', 'kill', 'lag', 'last_value', 'lateral', 'lead', 'leading', 'leave', 'left', 'like', 'limit', 'linear', 'lines', 'load', 'localtime', 'localtimestamp', 'lock', 'long', 'longblob', 'longtext', 'loop', 'low_priority', 'match', 'maxvalue', 'mediumblob', 'mediumint', 'mediumtext', 'middleint', 'minute_microsecond', 'minute_second', 'mod', 'modifies', 'natural', 'no_write_to_binlog', 'not', 'nth_value', 'ntile', 'null', 'numeric', 'of', 'on', 'optimize', 'optimizer_costs', 'option', 'optionally', 'or', 'order', 'out', 'outer', 'outfile', 'over', 'partition', 'percent_rank', 'precision', 'primary', 'procedure', 'purge', 'qualify', 'range', 'rank', 'read', 'read_write', 'reads', 'real', 'recursive', 'references', 'regexp', 'release', 'rename', 'repeat', 'replace', 'require', 'resignal', 'restrict', 'return', 'revoke', 'right', 'rlike', 'row', 'row_number', 'rows', 'schema', 'schemas', 'second_microsecond', 'select', 'sensitive', 'separator', 'set', 'show', 'signal', 'smallint', 'spatial', 'specific', 'sql', 'sql_big_result', 'sql_calc_found_rows', 'sql_small_result', 'sqlexception', 'sqlstate', 'sqlwarning', 'ssl', 'starting', 'stored', 'straight_join', 'system', 'table', 'tablesample', 'terminated', 'then', 'tinyblob', 'tinyint', 'tinytext', 'to', 'trailing', 'trigger', 'true', 'undo', 'union', 'unique', 'unlock', 'unsigned', 'update', 'usage', 'use', 'using', 'utc_date', 'utc_time', 'utc_timestamp', 'values', 'varbinary', 'varchar', 'varcharacter', 'varying', 'virtual', 'when', 'where', 'while', 'window', 'with', 'write', 'xor', 'year_month', 'zerofill'],
  oracle: ['access', 'add', 'all', 'alter', 'and', 'any', 'array', 'as', 'asc', 'case', 'char', 'check', 'column', 'comment', 'compress', 'connect', 'create', 'current', 'date', 'dec', 'decimal', 'default', 'delete', 'desc', 'distinct', 'drop', 'else', 'end', 'exclusive', 'exists', 'float', 'for', 'from', 'grant', 'group', 'having', 'identified', 'immediate', 'in', 'increment', 'index', 'initial', 'insert', 'integer', 'intersect', 'into', 'is', 'level', 'like', 'lock', 'long', 'maxextents', 'minus', 'mode', 'modify', 'noaudit', 'nocompress', 'not', 'nowait', 'null', 'number', 'of', 'offline', 'on', 'online', 'option', 'or', 'order', 'pctfree', 'prior', 'privileges', 'public', 'raw', 'rename', 'resource', 'revoke', 'row', 'rowid', 'rows', 'select', 'session', 'set', 'share', 'size', 'smallint', 'start', 'successful', 'synonym', 'sysdate', 'table', 'then', 'to', 'trigger', 'uid', 'union', 'unique', 'update', 'user', 'validate', 'values', 'varchar', 'varchar2', 'view', 'whenever', 'where', 'with'],
  mariadb: ['accessible', 'add', 'all', 'alter', 'analyze', 'and', 'as', 'asc', 'asensitive', 'before', 'between', 'bigint', 'binary', 'blob', 'both', 'by', 'call', 'cascade', 'case', 'change', 'char', 'character', 'check', 'collate', 'column', 'condition', 'constraint', 'continue', 'convert', 'create', 'cross', 'cube', 'cume_dist', 'current_date', 'current_time', 'current_timestamp', 'current_user', 'cursor', 'database', 'databases', 'day_hour', 'day_microsecond', 'day_minute', 'day_second', 'dec', 'decimal', 'declare', 'default', 'delayed', 'delete', 'dense_rank', 'desc', 'describe', 'deterministic', 'distinct', 'distinctrow', 'div', 'double', 'drop', 'dual', 'each', 'else', 'elseif', 'empty', 'enclosed', 'escaped', 'except', 'exists', 'exit', 'explain', 'false', 'fetch', 'first_value', 'float', 'float4', 'float8', 'for', 'force', 'foreign', 'from', 'fulltext', 'function', 'generated', 'get', 'grant', 'group', 'grouping', 'groups', 'having', 'high_priority', 'hour_microsecond', 'hour_minute', 'hour_second', 'if', 'ignore', 'in', 'index', 'infile', 'inner', 'inout', 'insensitive', 'insert', 'int', 'int1', 'int2', 'int3', 'int4', 'int8', 'integer', 'intersect', 'interval', 'into', 'io_after_gtids', 'io_before_gtids', 'is', 'iterate', 'join', 'json_table', 'key', 'keys', 'kill', 'lag', 'last_value', 'lateral', 'lead', 'leading', 'leave', 'left', 'like', 'limit', 'linear', 'lines', 'load', 'localtime', 'localtimestamp', 'lock', 'long', 'longblob', 'longtext', 'loop', 'low_priority', 'match', 'maxvalue', 'mediumblob', 'mediumint', 'mediumtext', 'middleint', 'minute_microsecond', 'minute_second', 'mod', 'modifies', 'natural', 'no_write_to_binlog', 'not', 'nth_value', 'ntile', 'null', 'numeric', 'of', 'on', 'optimize', 'optimizer_costs', 'option', 'optionally', 'or', 'order', 'out', 'outer', 'outfile', 'over', 'partition', 'percent_rank', 'precision', 'primary', 'procedure', 'purge', 'qualify', 'range', 'rank', 'read', 'read_write', 'reads', 'real', 'recursive', 'references', 'regexp', 'release', 'rename', 'repeat', 'replace', 'require', 'resignal', 'restrict', 'return', 'revoke', 'right', 'rlike', 'row', 'row_number', 'rows', 'schema', 'schemas', 'second_microsecond', 'select', 'sensitive', 'separator', 'set', 'show', 'signal', 'smallint', 'spatial', 'specific', 'sql', 'sql_big_result', 'sql_calc_found_rows', 'sql_small_result', 'sqlexception', 'sqlstate', 'sqlwarning', 'ssl', 'starting', 'stored', 'straight_join', 'system', 'table', 'tablesample', 'terminated', 'then', 'tinyblob', 'tinyint', 'tinytext', 'to', 'trailing', 'trigger', 'true', 'undo', 'union', 'unique', 'unlock', 'unsigned', 'update', 'usage', 'use', 'using', 'utc_date', 'utc_time', 'utc_timestamp', 'values', 'varbinary', 'varchar', 'varcharacter', 'varying', 'virtual', 'when', 'where', 'while', 'window', 'with', 'write', 'xor', 'year_month', 'zerofill'],
};

export function requote(target: Target, text: string): string {
  if (isPostgres(target)) return text;
  // MySQL and MariaDB refuse an identifier that begins or ends with a space
  // (`Incorrect column name`), even when it is quoted. The fixture has one
  // (`  col  w  space  `) precisely to test tricky names; trimming the edges
  // keeps it queryable while the interior spacing survives.
  if (target === 'mysql' || target === 'mariadb') {
    text = text.replace(/"((?:[^"]|"")+)"/g, (_w: string, name: string): string => `"${name.replace(/^\s+|\s+$/g, '')}"`);
  }
  const reserved = RESERVED[target];
  if (reserved !== undefined && reserved.length > 0) {
    // Quoting is restricted to the *column-definition* position (two-space or
    // tab indent inside `create table`), so `insert into t values (...)` keeps
    // its `values` keyword: the same word is a name here and a keyword there.
    const words = reserved.join('|');
    // Oracle folds an *unquoted* identifier to upper case, so a quoted one has
    // to be upper case as well or every unquoted reference to it stops
    // resolving (`select number from ...` looks for `NUMBER`).
    const quote = (name: string): string =>
      target === 'mssql'
        ? `[${name}]`
        : target === 'oracle'
          ? `"${name.toUpperCase()}"`
          : '`' + name + '`';
    // A column name, recognised by its indent inside `create table`. The search
    // runs table by table: an indented line in a view body or an index is an
    // expression, and quoting `select` there is a syntax error.
    text = text.replace(/^create\s+table\b[\s\S]*?\n\)[\t ]*(?:partition\s+by[^\n]*?)?[\t ]*(?:;|$)/gim, (body: string): string => {
      // A generated column's expression is indented like a column and its
      // keywords (`case`, `when`, `then`) are reserved words, so the expression
      // is lifted out before the column pass and put back afterwards.
      const expressions: string[] = [];
      const guarded = body.replace(
        /\bgenerated[\t ]+always[\t ]+as[\t ]*\([\s\S]*?\)[\t ]*(?:stored|virtual)\b/gi,
        (expression: string): string => `\u0001${expressions.push(expression) - 1}\u0001`,
      );
      return guarded
        .replace(
          new RegExp(`^([\\t ]{2,})(?!(?:primary|foreign|unique|constraint|check|key|references|on|match|deferrable|initially|generated|stored|virtual)\\b)(${words})(?=[\\t ])`, 'gim'),
          (_w: string, indent: string, name: string) => `${indent}${quote(name)}`,
        )
        // A reserved column named by a table constraint: `primary key (date)`
        // is as much a syntax error as the declaration was.
        .replace(new RegExp(`(\\b(?:primary\\s+key|foreign\\s+key|unique)\\s*\\()([^)]*)(\\))`, 'gi'),
          (_w: string, head: string, list: string, tail: string) =>
            `${head}${list.replace(new RegExp(`(^|,)([\\t ]*)(${words})\\b(?![\\t ]*\\()`, 'gi'), (_m: string, comma: string, gap: string, name: string) => `${comma}${gap}${quote(name)}`)}${tail}`)
        .replace(/\u0001(\d+)\u0001/g, (_w: string, i: string): string => expressions[Number(i)] ?? '');
    });
    // A relation name, recognised by following `create table` / `create view`.
    text = text.replace(new RegExp(`(\\bcreate\\s+(?:table|view)\\s+)(${words})\\b(?!\`)`, 'gi'), (_w, head: string, name: string) => `${head}${quote(name)}`);
    // The same word as the *inserted-into* table: `create table `lines`` quotes
    // it, and an unquoted `insert into lines` is a syntax error.
    text = text.replace(new RegExp(`(\\binsert\\s+into\\s+)(${words})\\b(?!` + String.fromCharCode(96) + `)`, 'gi'), (_w, head: string, name: string) => `${head}${quote(name)}`);
    // The same word after `references`: a quoted name has to match the quoted
    // relation, or the foreign key points at a table that does not exist.
    text = text.replace(new RegExp(`(\\breferences\\s+)(${words})(?=[\\s(])`, 'gi'), (_w, head: string, name: string) => `${head}${quote(name)}`);
    // A column list written by the fixture: `insert into t (character) ...`
    // names the same word the `create table` quoted, so it needs the quotes.
    text = text.replace(new RegExp(`(\\binsert\\s+into\\s+[\\w."\`\\[\\]]+\\s*\\()([^)]*)(\\))`, 'gi'),
      (_w: string, head: string, list: string, tail: string) =>
        `${head}${list.replace(new RegExp(`(^|,)([\\t ]*)(${words})\\b`, 'gi'), (_m: string, comma: string, gap: string, name: string) => `${comma}${gap}${quote(name)}`)}${tail}`);
  }
  if (target === 'mssql') {
    // String literals are skipped: the JSON bodies in `'{"foo": …}'` carry
    // double quotes that are data, not identifiers (`{[foo]: …}`).
    return text.replace(/'(?:[^']|'')*'|"((?:[^"]|"")+)"/g, (whole: string, name: string | undefined) =>
      name === undefined ? whole : '[' + name.replace(/""/g, '"') + ']');
  }
  if (target === 'oracle') {
    // A PG-quoted plain lower-case word (`"password"`) reaches the same column
    // the schema spells bare (`password`, which Oracle folds to upper case):
    // the quoted spelling would be a different, lower-case identifier. A
    // reserved word (`"user"`, `"integer"`) keeps its quotes.
    const reserved = RESERVED.oracle ?? [];
    return text.replace(/'(?:[^']|'')*'|"([a-z][a-z0-9_$#]*)"/g, (whole: string, name: string | undefined) =>
      name === undefined || reserved.includes(name) ? whole : name);
  }
  // Every quoted run outside a string literal is an identifier; the fixture's
  // JSON bodies live inside `'...'` and are left untouched.
  return text.replace(/'[^']*'|"((?:[^"]|"")+)"/g, (whole: string, name: string | undefined) =>
    name === undefined ? whole : '`' + name.replace(/""/g, '"') + '`');
}

/** The spelling given to a column whose declared type the target lacks. */
const UNKNOWN_TYPE: Record<Target, string> = {
  postgres: '',
  cockroachdb: '',
  mysql: 'varchar(255)',
  mariadb: 'varchar(255)',
  mssql: 'nvarchar(255)',
  oracle: 'varchar2(255)',
};

/**
 * Functions a `create view` body may call that the non-PostgreSQL targets have
 * no counterpart for. Matching one means the view cannot be created there.
 */
const POSTGRES_ONLY_FUNCTION =
  /\b(?:encode|decode|json_agg|jsonb_agg|array_agg|unnest|generate_series|string_agg|array_to_json|row_to_json|json_build_object|jsonb_build_object|to_tsvector|to_tsquery|plainto_tsquery|ts_rank|regexp_matches|xmltable|json_table|xmlparse|xmlagg|substring\s*\([^)]*from)\b/i;

/** Rewrites the column types of one `create table` statement. */
/**
 * The array-typed columns of one table, in declaration order, and the table's
 * columns as far as the first array -- the ones a cut row still carries.
 */
const ARRAY_COLUMNS = new Map<string, { columns: string[]; kept: string[] }>();

/**
 * Remembers a table's array-typed columns and the ones the rows before the
 * first array carry. The declaration line is read before the column rewriter
 * narrows its type: the type it writes is the alias that stands in for an
 * array, spelled like an ordinary column's, so the bracket is gone by then.
 */
function noteArrayColumns(statement: string, columns: string[], kept: string[]): void {
  const head = new RegExp(`^\\s*create\\s+table\\s+(${NAME})`, 'i').exec(statement);
  if (head === null) return;
  const table = tailName(head[1] ?? '').toLowerCase();
  const shape = ARRAY_COLUMNS.get(table) ?? { columns: [], kept: [] };
  for (const name of columns) if (!shape.columns.includes(name)) shape.columns.push(name);
  if (shape.kept.length === 0) shape.kept = kept;
  ARRAY_COLUMNS.set(table, shape);
}

export function retype(target: Target, text: string): string {
  const aliases = TYPE_ALIASES[target];
  // A statement carries the pg_dump comment that precedes it, so the head is
  // not the `create table` itself.
  if (!/^\s*create\s+table\b/im.test(text)) return text;
  // A definition may be written entirely on one line, or the closing
  // parenthesis may straddle the last column's line
  // (`recipient bigint ... references person(id));`). Every later pass reads one
  // column per line and expects the `\n)`, so both shapes are normalised here.
  // The table's closing parenthesis is the last character of the statement, so
  // it is taken from there rather than by a lazy match: a lazily matched `)`
  // stops at the first one, which in `references person(id));` is the
  // reference's own and not the table's.
  // The table's closing parenthesis is the statement's last character. A body
  // that is all on one line is split onto one column per line; a body whose
  // last line ends in `))` is the straddling form
  // (`references person(id));`), where the first `)` closes the reference and
  // the second would have been the table's. Its own `\n)` is written back so
  // every later pass, all of which anchor on it, sees the usual shape.
  text = text.replace(/^([\t ]*create\s+table\s+[\w."`]+[\t ]*\(\s*\n?)([\s\S]*)\n?\)([\t ]*;?)[\t ]*$/gim,
    (_whole: string, head: string, body: string, tail: string): string => {
      const split = body.split('\n');
      if (split.length === 1) {
        return `${head.replace(/\n$/, '')}\n  ${(split[0] ?? '').replace(/,[\t ]*/g, ',\n  ')}\n)${tail}`;
      }
      // The straddling form's last line is a column that ends in a bracket of
      // its own -- `references person(id)` -- while a normal body's last line is
      // a bare column definition. The `\n)` goes after that bracket.
      const joined = split.join('\n');
      if (!/references[^\n]*\)$/.test(joined)) return _whole;
      return `${head}${joined}\n)${tail}`;
    });
  // A named table constraint (`constraint fk_users_tasks foreign key (...)`)
  // has the exact shape of a column (`constraint` of type `fk_users_tasks`),
  // and the first two words cannot tell them apart: the line has to be lifted
  // out before the column rewriter runs, then put back.
  const constraints: string[] = [];
  // A constraint is not always on one line (`constraint foreign key(parent_id)`
  // wraps onto the next), so a match runs until the parenthesis it opens is
  // closed.
  const masked = text.replace(
    /\bgenerated[\t ]+always[\t ]+as[\t ]*\([\s\S]*?\)[\t ]*stored\b/gi,
    (body: string): string => `  \u0000${constraints.push(body) - 1}\u0000`,
  ).replace(
    /^[\t ]*,?[\t ]*(?:constraint\b[\s\S]*?(?:foreign[\t ]+key|primary[\t ]+key|unique[\t ]*\()|(?:foreign[\t ]+key|primary[\t ]+key|unique[\t ]*\()|check[\t ]*\()[\s\S]*?\)[\t ]*(?=\n|,|$)/gim,
    (line: string): string => `  \u0000${constraints.push(line) - 1}\u0000`,
  );
  const restored = masked.replace(
    // The type arm is multi-word so `double precision` is read whole: a
    // single-word arm takes the *column name* `double` and then the bare type
    // `double`, leaving `double precision` in the statement.
    // The type arm names the fixture's multi-word types explicitly and then
    // falls back to a single word, so `id bigserial primary key` yields
    // `bigserial` (a constraint keyword would otherwise be read as the type).
    // The indent is `\s+`, not `\s{2,}`: part of the fixture indents its
    // columns with a single tab, which is one character and so never matched a
    // two-character quantifier.
    // The fixture also spells some tables with the comma leading the line
    // (`\n, url text`), so the comma is part of the prefix.
    /^([\t ]+|,[\t ]*)(?!(?:case|when|then|else|end)\b)(`[^`]+`|"[^"]+"|\[[^\]]+\]|[A-Za-z_][\w]*)([\t ]+)(timestamp without time zone|timestamp with time zone|double precision|character varying|[A-Za-z_][\w]*)(\((?:\s*\d+\s*,\s*)*\s*(?:\d+|[A-Z]+)(?:\s*,\s*\d+)?\s*\))?((?:\[\])+)?(?=\s|,|\)|$)/gm,
    (
      whole: string,
      indent: string,
      column: string,
      gap: string,
      type: string,
      size: string | undefined,
      array: string | undefined,
    ): string => {
      const lower = type.trim().toLowerCase();
      // A generated column's expression is indented exactly like a column
      // definition, so its keywords reach here as if they were type names.
      if (
        [
          'primary', 'foreign', 'unique', 'constraint', 'check', 'key', 'not', 'null', 'default',
          'case', 'when', 'then', 'else', 'end', 'as',
          // `on delete cascade` / `on update set null` wrap onto their own
          // lines, where the first word is a keyword rather than a type.
          'on', 'delete', 'update', 'cascade', 'set', 'no', 'action', 'restrict', 'match',
        ].includes(lower)
      ) {
        return whole;
      }
      // A table-level constraint may sit on any indent (the fixture has tables
      // whose columns are indented by two spaces), so it is recognised by the
      // keywords that follow the first word rather than by its indentation:
      // `constraint ? foreign key (...)`, `foreign key (...)`, `unique (...)`,
      // `check (...)`.
      // An array column has no portable spelling on any of the targets: it
      // becomes its element type, and a spec that depends on the array sees
      // the engine reject the value instead of silently getting one column of
      // text. The alias is looked up under the written spelling first, so an
      // alias can name the array form (`integer[]`) where the engine has a
      // type for it, then under the element type. The alias is used whole:
      // `varchar` reached from `varchar[]` has to keep the width its alias
      // carries, or the column has no length at all.
      if (array !== undefined) {
        return `${indent}${column}${gap}${aliases[`${lower}[]`] ?? aliases[lower] ?? UNKNOWN_TYPE[target]}`;
      }
      const replacement = aliases[lower];
      // A type the target has never heard of is one the fixture declared
      // itself: a `create type ? as enum (...)`, a domain, or a composite. Those
      // statements are skipped (the target has no counterpart), so the declared
      // type would otherwise be a syntax error that truncates the whole load.
      // `varchar` keeps the column addressable; a spec that needs the domain
      // sees an ordinary text column rather than a missing table.
      // PostgreSQL and CockroachDB take the fixture as written, so a type their
      // table does not list is one they already understand: replacing it with
      // the empty `UNKNOWN_TYPE` erased `bigserial` from every table.
      if (replacement === undefined) {
        return isPostgres(target) ? whole : `${indent}${column}${gap}${UNKNOWN_TYPE[target]}`;
      }
      // A size the alias already carries wins over the declared one, and a
      // modifier the alias cannot express (`geometry(POINT, 4326)`) is dropped
      // with it. `char(4)` is a width, though, not a modifier: taking the
      // alias's `char(1)` there truncates the fixture's own values (`A001`).
      const suffix = /\d/.test(replacement) ? '' : (size ?? '');
      const kept = /^char\b/i.test(replacement) && size !== undefined
        ? replacement.replace(/\([^)]*\)/, size)
        : replacement;
      return `${indent}${column}${gap}${kept}${suffix}`;
    },
  );
  if (/^\s*create\s+table\b/im.test(text)) {
    const names: string[] = [];
    const arrays: string[] = [];
    const columns: string[] = [];
    // The declaration is read before the rewriter: its rewrite turns an array
    // type into the alias that stands in for it, so the bracket is gone.
    const opened = masked.split('\n').slice(1);
    for (const line of opened) {
      if (/^[\t ]*[,)]/.test(line)) continue;
      const column = /^[\t ]*,?[\t ]*("?[\w$-]+"?|`[^`]+`|\[[^\]]+\])([\t ]+)([\s\S]*)$/i.exec(line);
      if (column === null) continue;
      const name = unquoteName(column[1] ?? '');
      const rest = (column[3] ?? '').trim();
      const word = /^("?[\w$-]+"?|`[^`]+`|\[[^\]]+\])/.exec(rest)?.[1] ?? '';
      if (
        rest === '' ||
        /^(?:primary|foreign|unique|constraint|check|key|not|null|default|case|when|then|else|end|on|delete|update|cascade|set|no|action|restrict|match|references)$/i.test(unquoteName(word)) ||
        unquoteName(word) === name
      ) {
        continue;
      }
      if (names.includes(name)) continue;
      names.push(name);
      columns.push(name);
      // The type is written `integer[]`, so the bracket follows the type
      // rather than the name: the name is the one the line opens with.
      if (/(?:\[\])+\s*(?:,|\)|$)/.test(line)) arrays.push(name);
    }
    const first = arrays.length === 0 ? columns.length : Math.min(...arrays.map((name) => names.indexOf(name)));
    if (arrays.length > 0) noteArrayColumns(text, arrays, columns.slice(0, first));
  }
  return restored.replace(/\u0000(\d+)\u0000/gu, (_w: string, i: string): string => constraints[Number(i)] ?? '');
}

/**
 * `E'...'` is PostgreSQL's escape string: the backslash means something inside
 * it, and SQL Server has no such prefix (it reads `E` as an alias and then
 * chokes on the body). The value is re-emitted as an ordinary literal.
 */
export function unescapeLiteral(target: Target, text: string): string {
  if (isPostgres(target)) return text;
  return text.replace(/\bE'((?:[^'\\]|\\.|'')*)'/gi, (whole: string, body: string): string => {
    if (target === 'mysql' || target === 'mariadb') return whole;
    return "'" + body.replace(/\\/g, '') + "'";
  });
}

/**
 * PostgreSQL is the only engine that allows a table with no columns, and the
 * fixture has two of them (`private_table`, `rollen`). Everywhere else
 * `create table t ()` is a syntax error, and because a client that reads the
 * file as a script stops at the first error it would truncate the whole load
 * to whatever preceded it -- which is what made most of the fixture metadata
 * rows missing. A single nullable column keeps the table (and any view or
 * foreign key naming it) alive at the cost of one attribute no spec reads.
 */
function padEmptyTable(target: Target, text: string): string {
  if (isPostgres(target)) return text;
  return text.replace(
    /(\bcreate\s+table\s+(?:if\s+not\s+exists\s+)?[\w."`\[\]]+\s*)\(\s*\)/gi,
    (_whole: string, head: string): string => `${head}(${EMPTY_COLUMN[target]})`,
  );
}

/** The lone column `padEmptyTable` gives a table that upstream leaves bare. */
const EMPTY_COLUMN: Record<Target, string> = {
  postgres: '',
  cockroachdb: '',
  mysql: '`empty` tinyint null',
  mariadb: '`empty` tinyint null',
  mssql: '[empty] int null',
  oracle: 'empty number null',
};

/**
 * `menagerie` names each of its columns after that column's own type
 * (`double double NOT NULL`, `date date NOT NULL`). An identifier repeated
 * immediately by itself is read as two type words by every target, losing the
 * column, so the *name* is quoted. Only the exact `word word` shape is touched:
 * a column named after a type with a different type (`date text`) is legal and
 * is left alone.
 */
function quoteSelfNamedColumns(target: Target, text: string): string {
  if (isPostgres(target)) return text;
  // Oracle has no backticks, and folds an unquoted identifier to upper case,
  // so the quoted name has to be upper case to keep resolving.
  const quote =
    target === 'mssql'
      ? (n: string): string => `[${n}]`
      : target === 'oracle'
        ? (n: string): string => `"${n.toUpperCase()}"`
        : (n: string): string => '`' + n + '`';
  return text.replace(
    /^(\s{2,})([a-z_][\w]*)(\s+)(\2|float)(?=\s|,|$)/gim,
    (whole: string, indent: string, name: string, gap: string, type: string): string => {
      // `double float` is the fixture's `double double precision` after the
      // type was retyped; SQL Server reads the leading `double` as the start
      // of `double precision` and rejects it, so the name is bracketed. Any
      // other column named differently from its type is left alone.
      if (target === 'mssql' && name.toLowerCase() === 'double' && type.toLowerCase() === 'float') {
        return `${indent}${quote(name)}${gap}${type}`;
      }
      if (name !== type) return whole;
      return `${indent}${quote(name)}${gap}${name}`;
    },
  );
}

/**
 * MySQL and MariaDB require the referencing columns to match a key on the
 * referenced table *in the same order*, where PostgreSQL resolves a foreign key
 * against any unique key with the same column set. `users_tasks` is keyed
 * `(task_id, user_id)` but `touched_files` refers to `(user_id, task_id)`, so
 * the reverse order has to be indexed too or the constraint is refused.
 */
export function mirrorForeignKeyKeys(target: Target, text: string): string {
  if (target !== 'mysql' && target !== 'mariadb' && target !== 'mssql' && target !== 'oracle') return text;
  const statements = text.split(';');
  // Every target but PostgreSQL has a single namespace per database, so
  // dropping the schema prefixes makes `public.articles` (a view) collide with
  // `private.articles` (the table it selects from). The view is the one that
  // has to go: it is a redirection, and the table carries the rows and the
  // foreign keys that the specs read.
  const tables = new Set(
    statements
      .map((statement) => /create\s+table\s+`?([\w]+)`?\s*\(/i.exec(statement)?.[1])
      .filter((name): name is string => name !== undefined),
  );
  const withoutShadowViews = statements.filter((statement, index, all) => {
    const view = /create\s+(?:or\s+replace\s+)?view\s+`?([\w]+)`?/i.exec(statement);
    if (view !== null && tables.has(view[1] ?? '')) return false;
    // The fixture defines some tables twice, once per schema (`v1.parents` and
    // `v2.parents`); with the prefixes gone the second definition is a
    // duplicate. The first one wins, and it is the one the foreign keys that
    // follow it were written against.
    const table = /create\s+table\s+`?([\w]+)`?\s*\(/i.exec(statement)?.[1];
    if (table === undefined) return true;
    return all.findIndex((other) => /create\s+table\s+`?([\w]+)`?\s*\(/i.exec(other)?.[1] === table) === index;
  });
  const keys = new Map<string, string[]>();
  for (const statement of withoutShadowViews) {
    const table = /create\s+table\s+`?([\w]+)`?\s*\(/i.exec(statement);
    if (table === null) continue;
    const key = /\bprimary\s+key\s*\(([^)]*)\)/i.exec(statement);
    if (key !== null) {
      keys.set(table[1] ?? '', (key[1] ?? '').split(',').map((c) => c.trim().replace(/`/g, '')));
    }
  }
  // Columns each table is referred to by, and whether the reference is in an
  // order its own primary key does not already index.
  const mirrors = new Map<string, string[]>();
  for (const statement of withoutShadowViews) {
    for (const ref of statement.matchAll(/\breferences\s+`?([\w]+)`?\s*\(([^)]*)\)/gi)) {
      const table = ref[1] ?? '';
      const columns = (ref[2] ?? '').split(',').map((c) => c.trim().replace(/`/g, ''));
      const key = keys.get(table);
      if (key === undefined || key.length !== columns.length) continue;
      if (columns.every((c, i) => c === key[i])) continue;
      if (!columns.every((c, i) => c === [...key].reverse()[i])) continue;
      mirrors.set(table, columns);
    }
  }
  if (mirrors.size === 0) return text;
  // The index has to land immediately after the table it indexes: later, and
  // the referencing `create table` has already been refused.
  const mirrored = withoutShadowViews
    .map((statement, index): string => {
      const table = /create\s+table\s+`?([\w]+)`?\s*\(/i.exec(statement)?.[1] ?? '';
      const columns = mirrors.get(table);
      if (columns === undefined) return statement;
      // `unique` is required: MySQL resolves a foreign key against a *unique*
      // key only, and a plain index is refused with 6125.
      const index2 = `create unique index ${table}_${columns.join('_')} on ${table} (${columns.join(', ')});`;
      // `statements` is a `;` split, so the separator belongs to the space at
      // the start of the next entry; the index is appended after this one.
      return `${statement};\n${index2}`;
    })
    .join(';');
  return dedupeConstraintNames(mirrored, target === 'oracle' ? 'mysql' : target);
}

/**
 * PostgreSQL does not require a foreign key column and the key it points at to
 * share a type (`message.sender bigint references person(id)` where `person.id`
 * is `integer`), and it compares them by value. MySQL and MariaDB refuse the
 * table outright with `errno 150 "Foreign key constraint is incorrectly
 * formed"`, so each such column is retyped to the type its key declares.
 *
 * Runs over the whole statement list and *after* `convert`, which is what turns
 * an inline `references` into the table-level constraint this reads.
 */
export function alignForeignKeyTypes(target: Target, list: string[]): string[] {
  // Oracle enforces the same rule (`ORA-02267 column type incompatible with
  // referenced column type`), and SQL Server answers `Msg 1778 is not the
  // same data type as referencing column`.
  if (target !== 'mysql' && target !== 'mariadb' && target !== 'oracle' && target !== 'mssql') return list;
  const tableOf = (statement: string): string | undefined =>
    /create\s+table\s+[`"\[]?([\w]+)[`"\]]?\s*\(/i.exec(statement)?.[1];
  // The declared type of every column of every table, by table then column.
  const types = new Map<string, Map<string, string>>();
  const addColumn = (table: string, line: string): void => {
    const column = /^[\t ]*[`"\[]?([\w]+)[`"\]]?[\t ]+([a-z][\w]*(?:\s*\([^)]*\))?)/i.exec(line);
    if (column === null) return;
    const columns = types.get(table) ?? new Map<string, string>();
    columns.set((column[1] ?? '').toLowerCase(), (column[2] ?? '').trim().toLowerCase());
    types.set(table, columns);
  };
  for (const statement of list) {
    const table = tableOf(statement);
    if (table !== undefined) {
      for (const line of statement.split('\n')) addColumn(table, line);
    }
    // `alter table t add <column type>` (SQL Server drops the `column` word):
    // the column belongs to the table from that point on, and a later foreign
    // key to it has to see the type.
    const alter = /^alter\s+table\s+[`"\[]?([\w]+)[`"\]]?\s+add\s+(?!constraint\b|primary\b|foreign\b|unique\b|check\b)([^\n]+)/i.exec(statement);
    if (alter !== null) addColumn(alter[1] ?? '', `  ${alter[2] ?? ''}`);
  }
  return list.map((statement) => {
    const table = tableOf(statement) ?? /^alter\s+table\s+[`"\[]?([\w]+)[`"\]]?/i.exec(statement)?.[1];
    if (table === undefined) return statement;
    const columns = types.get(table);
    if (columns === undefined) return statement;
    for (const key of statement.matchAll(
      /foreign\s+key\s*\(\s*[`"]?([\w]+)[`"]?\s*\)\s*references\s+[`"]?([\w]+)[`"]?\s*\(\s*[`"[]?([\w]+)[`"\]]?\s*\)/gi,
    )) {
      // Oracle folds an unquoted identifier to upper case, so the referenced
      // column arrives as `ID` while the table map holds `id`.
      const column = (key[1] ?? '').toLowerCase();
      const referenced = types.get(key[2] ?? '')?.get((key[3] ?? '').toLowerCase());
      const declared = columns.get(column);
      if (referenced === undefined || declared === undefined || declared === referenced) continue;
      // Only the type token is replaced: the column keeps its nullability and
      // every other modifier.
      // No word boundary after the type: a `varchar2(255)` ends in `)`, so a
      // `\\b` there matches nothing at all.
      const escaped = declared.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      statement = statement.replace(
        new RegExp('^([\\t ]*[`"]?' + column + '[`"]?[\\t ]+)' + escaped + '(?![\\w(])', 'im'),
        `$1${referenced}`,
      );
      columns.set(column, referenced);
    }
    // SQL Server keeps the column-level `references t(c)` in place (no other
    // target does), and a column-level key has the same type rule.
    for (const line of statement.split('\n')) {
      // A table-level constraint names no column to retype: `foreign key
      // (...) references t` would read `foreign` as a column of type `key`.
      if (/^[\t ]*(?:constraint|foreign|primary|unique|check|key)\b/i.test(line)) continue;
      const addHead = /^([\t ]*alter\s+table\s+[`"\[]?[\w]+[`"\]]?[\t ]+add[\t ]+(?:column[\t ]+)?)/i.exec(line)?.[1] ?? '';
      const inline = /^([\t ]*[`"\[]?([\w]+)[`"\]]?[\t ]+)([a-z][\w]*(?:\s*\([^)]*\))?)([\s\S]*\breferences\s+[`"\[]?([\w]+)[`"\]]?\s*\(\s*[`"\[]?([\w]+)[`"\]]?\s*\))([\s\S]*)$/i.exec(
        line.slice(addHead.length),
      );
      if (inline === null) continue;
      const column = (inline[2] ?? '').toLowerCase();
      const referenced = types.get(inline[5] ?? '')?.get((inline[6] ?? '').toLowerCase());
      const declared = columns.get(column);
      if (referenced === undefined || declared === undefined || declared === referenced) continue;
      statement = statement.replace(line, `${addHead}${inline[1] ?? ''}${referenced}${inline[4] ?? ''}${inline[7] ?? ''}`);
      columns.set(column, referenced);
    }
    return statement;
  });
}

/**
 * MySQL and MariaDB keep foreign key names in the *schema* namespace, where
 * PostgreSQL scopes them to their table. The fixture has several tables with a
 * `user` constraint, so the second `add constraint user` is refused with 1826.
 * A duplicate is renamed, which keeps the constraint and its embedding intact:
 * the name is metadata the specs do not read.
 */
function dedupeConstraintNames(text: string, target: Target = 'mysql'): string {
  if (target === 'mssql') {
    // SQL Server keeps constraint names in the schema namespace as well
    // (`There is already an object named 'user' in the database`), and spells
    // them bracketed (`constraint [user]`) or bare.
    const seen = new Map<string, number>();
    const keyword = /^(?:foreign|primary|unique|check|default|references)$/i;
    return text.replace(/\bconstraint\s+(\[([^\]]+)\]|([\w]+))/gi, (whole: string, written: string, bracketed: string | undefined, bare: string | undefined): string => {
      const name = (bracketed ?? bare ?? '').toLowerCase();
      if (bracketed === undefined && keyword.test(name)) return whole;
      const count = seen.get(name) ?? 0;
      seen.set(name, count + 1);
      if (count === 0) return whole;
      return `constraint [${`${name}_${count}`}]`;
    });
  }
  if (target === 'oracle') {
    // Oracle keeps constraint names in the schema namespace too: a name is
    // written `"user"` or bare (`constraint user`), and a second use is
    // `ORA-02264: name already used by an existing constraint`.
    const seen = new Set<string>();
    const keyword = /^(?:foreign|primary|unique|check|default|references)$/i;
    return text.replace(/\bconstraint\s+("([^"]+)"|([\w]+))/gi, (whole: string, written: string, quoted: string | undefined, bare: string | undefined): string => {
      const name = (quoted ?? bare ?? '').toLowerCase();
      if (quoted === undefined && keyword.test(name)) return whole;
      if (!seen.has(name)) {
        seen.add(name);
        return whole;
      }
      let same = 1;
      while (seen.has(`${name}_${same}`)) same += 1;
      const unique = `${name}_${same}`;
      seen.add(unique);
      return `constraint "${unique}"`;
    });
  }
  const seen = new Map<string, number>();
  return text.replace(/\bconstraint\s+`([^`]+)`/gi, (whole: string, name: string): string => {
    const count = seen.get(name) ?? 0;
    seen.set(name, count + 1);
    return count === 0 ? whole : `constraint \`${name}_${count}\``;
  });
}

/**
 * PostgreSQL lets an `insert` name fewer values than the table has columns and
 * fills the rest from their defaults. Every other engine counts the values and
 * answers `1136 Column count doesn't match value count`, which stops the whole
 * script. The omission is resolved from the converted `create table`, so the
 * row ends up with the values PostgreSQL would have stored.
 */
/** How many values the row that opens at `rest` writes. */
function countValues(rest: string): number {
  // The count is over the row's values, so a leading parenthesis is optional
  // and never the first value itself.
  const open = rest.search(/\S/);
  if (rest[open] !== '(') return 0;
  const row = rest.slice(open + 1);
  let depth = 0;
  let count = 1;
  let quoted = false;
  for (let i = 0; i < row.length; i++) {
    const char = row[i];
    // A `,` or a `)` inside a string is the value's, not the row's.
    if (char === "'") {
      if (quoted && row[i + 1] === "'") i++;
      else quoted = !quoted;
    } else if (quoted) {
      continue;
    } else if (char === '(') depth++;
    else if (char === ')') {
      if (depth === 0) return count;
      depth--;
    } else if (char === ',' && depth === 0) count++;
    else if (char === ';' && depth === 0) return count;
  }
  return count;
}

/** The length of the first row's value list, from its first character to its closing `)`. */
function valuesLength(rest: string): number {
  let depth = 0;
  let quoted = false;
  for (let i = 0; i < rest.length; i++) {
    const char = rest[i];
    if (char === "'") {
      if (quoted && rest[i + 1] === "'") i++;
      else quoted = !quoted;
    } else if (quoted) {
      continue;
    } else if (char === '(') depth++;
    else if (char === ')') {
      if (depth === 0) return i;
      depth--;
    }
  }
  return rest.length;
}

/**
 * How many values the row after `values (` writes. The list `columnListPass`
 * wrote is not part of it: it is the column count, not the value count.
 */
function rowValues(rest: string): number {
  return countValues(rest);
}

export function padDefaults(target: Target, text: string, schema = ''): string {
  if (isPostgres(target)) return text;
  // The tables whose omitted columns all carry a default, and how many columns
  // each has: an omission is only replayable where a default fills it.
  const sizes = new Map<string, number>();
  const columnNames = new Map<string, string[]>();
  const defaults = new Map<string, Map<string, string>>();
  const padded = new Set<string>();
  const nullable = new Set<string>();
  // Columns the engine fills on its own (`identity(1,1)`, `generated … as
  // identity`, `auto_increment`). A row that omits one must leave it out of
  // the column list too: SQL Server refuses an explicit NULL or DEFAULT for
  // an identity (`Msg 339`), and Oracle refuses it for `generated always`.
  const identityColumns = new Map<string, Set<string>>();
  for (const statement of `${schema}${text}`.split(';')) {
    const match = /\bcreate\s+table\s+`?([\w]+)`?\s*\(/i.exec(statement);
    if (match === null) continue;
    const body = statement.slice(match.index + match[0].length, statement.lastIndexOf(')'));
    // The table body is scanned once, here and in the loop below, so the
    // columns a row omits are the trailing ones by name rather than by count.
    let depth = 0;
    let count = 0;
    let withDefault = 0;
    const names: string[] = [];
    const tableDefaults = new Map<string, string>();
    const tableIdentity = new Set<string>();
    defaults.set(match[1] ?? '', tableDefaults);
    identityColumns.set(match[1] ?? '', tableIdentity);
    let start = 0;
    for (let i = 0; i <= body.length; i++) {
      const char = body[i] ?? ',';
      if (char === '(') depth++;
      else if (char === ')') depth--;
      else if (char === ',' && depth === 0) {
        const column = body.slice(start, i).trim();
        start = i + 1;
        if (column === '' || /^(constraint|primary\s+key|foreign\s+key|unique\b|check\b)/i.test(column)) continue;
        count++;
        const spelled = /^(?:"?([^"\s]+)"?|`([^`]+)`)/
          .exec(column)?.slice(1).find((n) => n !== undefined) ?? '';
        names.push(spelled);
        // One spelling for a column name: the schema keeps a keyword column
        // quoted (`` `char` ``, `[field-with_sep]`) and the row's list may not.
        const lower = spelled.replace(/^[`"[]|[`"\]]$/g, '').toLowerCase();
        if (/\bidentity\s*\(|\bgenerated\s+(?:always\s+|by\s+default\s+)?as\s+identity\b/i.test(column)) {
          tableIdentity.add(lower);
          if (!/\bnot[\t ]+null\b/i.test(column)) nullable.add(`${match[1] ?? ''}.${lower}`);
          continue;
        }
        if (/\bdefault\b/i.test(column)) withDefault++;
        // A default may be a call with commas inside
        // (`to_timestamp('2017-12-14 01:02:30', 'YYYY-MM-DD HH24:MI:SS.FF')`):
        // splitting at the top-level comma keeps the whole expression, where a
        // regex would stop at the first one and the filler would be a broken
        // literal.
        const after = /\bdefault[\t ]+([\s\S]*)$/i.exec(column);
        const expression = after === null ? '' : (splitTop(after[1] ?? '')[0] ?? '');
        // Only the expression itself: `default 1 not null` and
        // `default to_timestamp(…) not null` both end in a column modifier.
        const literal = /^'(?:[^']|'')*'/.exec(expression)?.[0]
          ?? (expression.includes('(')
            ? expression.slice(0, expression.indexOf(')') + 1)
            : /^\S+/.exec(expression)?.[0]);
        if (literal !== undefined && literal !== '') tableDefaults.set(lower, literal);
        // An `auto_increment` column is filled by the engine exactly as a
        // default is, so a row that omits it can be padded with `default`.
        if (/\bauto_increment\b/i.test(column)) tableDefaults.set(lower, 'default');
        if (!/\bnot[\t ]+null\b/i.test(column)) nullable.add(`${match[1] ?? ''}.${lower}`);
      }
    }
    const name = match[1] ?? '';
    sizes.set(name, count);
    columnNames.set(name, names);
    // Every column carries a default when the body names as many defaults as
    // it has columns; a `not null` with no default would make the padded insert
    // fail where the original only failed on the count.
    if (withDefault === count - 1 || withDefault === count) padded.add(name);
  }
  if (sizes.size === 0) return text;
  // The list is the one `columnListPass` already wrote, so the padding lands in
  // the columns the fixture left out rather than in a guessed order.
  //
  // The rewrite is assembled from the string's own offsets rather than returned
  // from the replacer: `valuesIn` has to read the *original* row, and rendering
  // the padding through `String.replace` gives it the partially substituted
  // output instead (a second row would be counted against the first one's
  // filler).
  let out = '';
  let last = 0;
  // The match stops just inside the row (at the `(` where there is one), so the
  // values start right after it. A column list `columnListPass` wrote sits
  // before that point and is not counted as a value.
  const pattern = /(insert\s+into\s+`?([\w]+)`?)(?:\s*\(([^)]*)\))?\s+values\s*\(?/gi;
  for (let match = pattern.exec(text); match !== null; match = pattern.exec(text)) {
    const [whole, head, table, list] = [match[0], match[1] ?? '', match[2] ?? '', match[3]];
    if (!columnNames.has(table)) continue;
    if (list === undefined && !padded.has(table)) continue;
    // The pass is idempotent: a row it already rewrote opens its filler with
    // `values (default, ...)`, and counting that filler again would pad a
    // padded row.
    if (/^\s*default\s*[,)]/i.test(text.slice(match.index + whole.length, match.index + whole.length + 24))) continue;
    // A row the fixture already writes in full needs no filler; only a short
    // row replays PostgreSQL's omitted trailing defaults.
    const start = match.index + whole.length;
    const counted = rowValues('(' + text.slice(start));
    const all = columnNames.get(table) ?? [];
    const missing = all.length - counted;
    if (missing <= 0 || counted === 0) continue;
    // PostgreSQL pads the row positionally: a column list is read as written
    // and its first `counted` names are the ones the row filled.
    const named = (list === undefined
      ? all.slice(0, counted)
      : list.split(',').map((c) => c.trim().replace(/^`|`$/g, ''))).slice(0, counted);
    if (named.length !== counted || named.length === 0) continue;
    // The columns the row leaves out, in the table's declaration order. A
    // column with a default takes it, a nullable one without a default takes
    // NULL -- which is what PostgreSQL pads the row with too. A `not null`
    // without a default has no value here and is left alone.
    // Both sides are compared in one spelling: the schema keeps a keyword
    // column quoted (`` `char` ``) while the row's column list is written bare.
    const lowerOf = (c: string): string => c.replace(/^[`"[]|[`"\]]$/g, '').toLowerCase();
    const namedSet = new Set(named.map(lowerOf));
    // An identity column the row omits is not listed at all: the engine fills
    // it, and naming it with a filler would be refused.
    const identities = identityColumns.get(table) ?? new Set<string>();
    const omitted = all.filter((c) => !namedSet.has(lowerOf(c)) && !identities.has(lowerOf(c)));
    if (omitted.length === 0) continue;
    if (!omitted.every((c) => defaults.get(table)?.has(lowerOf(c)) === true || nullable.has(`${table}.${lowerOf(c)}`))) continue;
    const filler = omitted.map((c) => defaults.get(table)?.get(lowerOf(c)) ?? 'NULL').join(', ');
    // The filler goes ahead of the row's values, so the column list carries the
    // omitted columns first or the values would land in the wrong column.
    const spelled = ` (${[...omitted, ...named].map((c) => listedColumn(target, bareColumnName(c))).join(', ')})`;
    // Every row in the `values` list gets the filler, not only the first:
    // PostgreSQL pads each row positionally.
    let cursor = start;
    const first = valuesLength(text.slice(cursor));
    let rows = `${filler}, ${text.slice(cursor, cursor + first + 1)}`;
    cursor += first + 1;
    let next = /^\s*,\s*\(/.exec(text.slice(cursor));
    while (next !== null) {
      cursor += next[0].length;
      const length = valuesLength(text.slice(cursor));
      rows += `, (${filler}, ${text.slice(cursor, cursor + length + 1)}`;
      cursor += length + 1;
      next = /^\s*,\s*\(/.exec(text.slice(cursor));
    }
    out += text.slice(last, match.index) + head + spelled + ` values (${rows}`;
    last = cursor;
  }
  return `${out}${text.slice(last)}`;
}


/**
 * MySQL reads a string literal written into a `json` column as a run of JSON
 * tokens, so `'{"foo":{"int":1}}'` arrives as several values and the row is
 * short (`ERROR 1136`). `CONVERT(... , JSON)` takes the literal as one value;
 * the row is then cut at the JSON column, so every value it keeps lines up with
 * the column it is listed under.
 */
function jsonLiteral(target: Target, text: string, schema: string): string {
  if (target !== 'mysql' && target !== 'mariadb') return text;
  const shapes = new Map<string, { json: string; before: string[] }>();
  for (const statement of schema.split(';')) {
    const head = /^\s*create\s+table\s+`?(\w+)`?\s*\(([\s\S]*)\)\s*$/i.exec(statement.trim());
    if (head === null) continue;
    const names: string[] = [];
    let json = -1;
    for (const line of (head[2] ?? '').split('\n')) {
      const column = /^\s*`?([\w$-]+)`?\s+(\w+)/.exec(line);
      if (column === null) continue;
      names.push(column[1] ?? '');
      if (/^json$/i.test(column[2] ?? '')) json = names.length - 1;
    }
    if (json >= 0) shapes.set(head[1] ?? '', { json: names[json] ?? '', before: names.slice(0, json) });
  }
  if (shapes.size === 0) return text;
  return text.replace(
    /\binsert\s+into\s+`?(\w+)`?\s*\(([^)]*)\)\s*values\s*\(([^;]*)\)\s*;?/gi,
    (whole: string, table: string, list: string, values: string): string => {
      const shape = shapes.get(table);
      if (shape === undefined) return whole;
      const named = list.split(',').map((name) => name.trim().replace(/^`|`$/g, ''));
      const at = named.indexOf(shape.json);
      if (at < 0) return whole;
      const cells = splitValues(values);
      const literal = cells[at];
      if (literal === undefined || literal.length < 2 || literal[0] !== "'" || literal[literal.length - 1] !== "'") return whole;
      cells[at] = `CONVERT(${literal}, JSON)`;
      // The row's own values are still aligned once the literal is one value:
      // the columns after the JSON keep theirs (`("field-with_sep")` is not
      // lost). Only a row that already lists fewer columns than values is cut
      // at the JSON, so every value it keeps lines up with its column.
      if (named.length === cells.length) {
        return `INSERT INTO \`${table}\` (${named.map((name) => `\`${name}\``).join(', ')}) values (${cells.join(', ')});`;
      }
      const columns = named.slice(0, at + 1).map((name) => `\`${name}\``).join(', ');
      return `INSERT INTO \`${table}\` (${columns}) values (${cells.slice(0, at + 1).join(', ')});`;
    },
  );
}

/** The values of one row, split on the commas that sit outside a literal. */
function splitValues(values: string): string[] {
  const cells: string[] = [];
  let quote = false;
  let cell = '';
  for (let i = 0; i < values.length; i++) {
    const char = values[i] ?? '';
    if (char === "'") {
      const escaped = values[i + 1] === "'";
      cell += escaped ? "''" : "'";
      i += escaped ? 1 : 0;
      quote = escaped ? quote : !quote;
      continue;
    }
    if (char === ',' && !quote) {
      cells.push(cell.trim());
      cell = '';
      continue;
    }
    cell += char;
  }
  cells.push(cell.trim());
  return cells;
}

/**
 * An array column takes its element type on every target but PostgreSQL, so the
 * literal PostgreSQL writes for it (`'{1,2}'`) is a value no engine can convert
 * (`ORA-01722`, `ERROR 1366`). SQL Server and Oracle cannot reach the column
 * without the ones after it either: neither has a way to fill one column of a
 * `values` list by default (`default` is the whole row on Oracle), and MySQL's
 * `default` is refused under `strict` mode. So the load is cut before the first
 * array column: the columns that precede it keep their values, and an `insert`
 * that would carry an array anywhere else is dropped rather than failed. Every
 * table stays queryable -- which is what a spec needs -- and the array column
 * reads as `null`.
 */
/** Whether MySQL/MariaDB reads `name` as a keyword, so it has to be quoted in a column list. */
function reservedMysqlName(name: string): boolean {
  const lower = name.toLowerCase();
  return (RESERVED.mysql ?? []).includes(lower) || (RESERVED.mariadb ?? []).includes(lower);
}

/**
 * The column name as the target spells it in a list: SQL Server brackets and
 * Oracle double quotes when the name is not plain upper case (the schema keeps
 * the source's own `"field-with_sep"` spelling, so the quotes have to match
 * it), MySQL and MariaDB backticks. A plain name stays bare on Oracle.
 */
function listedColumn(target: Target, name: string): string {
  if (target === 'mssql') return `[${name}]`;
  if (target === 'oracle') {
    // A reserved word is quoted the way the schema quoted it (`"DATE"`), and a
    // quoted name keeps its own spelling (`"cHostname"`, `"field-with_sep"`).
    if ((RESERVED.oracle ?? []).includes(name.toLowerCase())) return `"${name.toUpperCase()}"`;
    // An unquoted Oracle name folds to upper case, so only a lower-case or
    // plain word resolves bare; `"cHostname"` has to stay quoted.
    if (/^[a-z][a-z0-9_$#]*$/.test(name)) return name;
    return `"${name}"`;
  }
  if (target === 'mysql' || target === 'mariadb') return '`' + name + '`';
  return name;
}

/** The name without the brackets or backticks a converted schema spells it with. */
function bareColumnName(name: string): string {
  return name.replace(/^[`"\[]+|[`"\]]+$/g, '');
}

export function cutAtArrayColumns(text: string, target?: Target): string {
  let out = '';
  let last = 0;
  // A row may wrap onto the next line (`,\n  (?, ?)`), so the literal spans
  // newlines. The text is read, not replaced: a statement here may hold several
  // rows (`values (...), (...)`), and a replacement that cut the first would
  // move the second row's values onto it.
  // A value the conversion rewrote may carry its own parentheses
  // (`to_timestamp('2017-12-14 01:02:30', 'YYYY-MM-DD HH24:MI:SS.FF')`), so the
  // row pattern takes one level of them inside the row's own parentheses.
  const cell = '(?:[^()]|\\([^()]*\\))*';
  const pattern = new RegExp(
    `\\binsert\\s+into\\s+(${NAME})\\s*(?:\\(([^()]*)\\)\\s*|\\s+)values\\s+((?:\\(${cell}\\)(?:\\s*,\\s*|(?=\\s*;)))+)`,
    'gi',
  );
  for (let match = pattern.exec(text); match !== null; match = pattern.exec(text)) {
    const [whole, table, list, row] = [match[0], match[1] ?? '', match[2], match[3] ?? ''];
    const tail = whole.length;
    const shape = ARRAY_COLUMNS.get(tailName(table).toLowerCase());
    if (shape === undefined) continue;
    const columns = shape.columns.map((name) => name.toLowerCase());
    // A row whose header already stops before the array is the cut shape: the
    // columns it names are the ones the statement keeps.
    const stated = splitTop(list ?? '').map((cell) => unquoteName(cell));
    const named = stated.length === 0 ? shape.kept : stated;
    // Every row of a multi-row statement is read against the one header, so
    // each is cut where the header names an array.
    const groups = splitRows(row);
    const sizes = groups.map((cells) => cells.length);
    if (sizes.some((size) => size !== named.length && !(list === undefined && size < named.length))) continue;
    // The row is read against the header of its own width: a cut row carries
    // the columns before the array, not the table's.
    const cells0 = groups[0] ?? [];
    const header = cells0.length === named.length ? named : shape.kept;
    if (header.length !== cells0.length && groups.some((cells) => cells.length !== header.length)) continue;
    // Every column that is not an array is kept, in its own order: the column
    // list names it, so a column after the array still takes the value the
    // row gave it (`("field-with_sep")` after `arr_data` keeps its `3`). An
    // insert whose only columns are arrays has nothing to keep: an
    // `insert into t () values ()` is not a statement any target accepts, so
    // it is dropped.
    const keptIndexes = header
      .map((name, index) => ({ name, index }))
      .filter(({ name }) => !columns.includes(name.toLowerCase()));
    if (keptIndexes.length === 0 || groups.some((cells) => cells.length !== header.length)) {
      const gap = text.slice(last, match.index);
      // Only the trailing spaces of the line go: the newlines are the `GO`
      // separators SQL Server reads, and stripping one glues the next piece of
      // the gap onto it (`GO;`).
      out += gap.trim() === '' && gap.includes(';') ? gap : gap.replace(/[ \t]*$/, '');
      last = match.index + tail;
      continue;
    }
    const kept = keptIndexes.map(({ name }) => name);
    const rows = groups
      .map((cells) => `(${keptIndexes.map(({ index }) => cells[index]).join(', ')})`)
      .join(', ');
    // A kept column the target reads as a keyword (`char` on MySQL) needs the
    // quotes the `create table` gave it, and one with a hyphen resolves
    // quoted on every target.
    const quoted = kept.map((name) =>
      target === 'oracle' || target === 'mssql'
        ? listedColumn(target, name)
        : reservedMysqlName(name) || !/^\w+$/.test(name)
          ? '`' + name + '`'
          : name,
    );
    out += `${text.slice(last, match.index)}insert into ${table} (${quoted.join(', ')}) values ${rows}`;
    last = match.index + tail;
  }
  return `${out}${text.slice(last)}`;
}

/**
 * The rows of a `values` list: the cells of a list with no parenthesis are one
 * row, and anything else is bracketed row by row, split where a `)` is followed
 * by a `,` outside a literal.
 */
function splitRows(values: string): string[][] {
  const cells = splitTop(values);
  // A bracketed list is rows; a bare list is one row. Both can end in `)`
  // (`(1,'x'), (2,'y')` and `(1,'x')`), so the rows are only trusted when the
  // split produced more than one of them.
  if (values.trim() === '()') return [cells];
  // A bracketed list of rows is what nests: a `values` list is written as
  // `(row), (row)`, while one row's cells are a single bracketed group.
  if (!/^\s*\(.*\)\s*$/.test(values)) return [cells];
  const rows: string[][] = [];
  let row = '';
  let quoted = false;
  let depth = 0;
  let opened = 0;
  for (let i = 0; i < values.length; i++) {
    const char = values[i] ?? '';
    if (char === "'") {
      if (quoted && values[i + 1] === "'") { row += "''"; i++; continue; }
      quoted = !quoted;
    } else if (!quoted && char === '(') {
      depth++;
      if (depth === 1) { opened++; continue; }
    } else if (!quoted && char === ')') {
      depth--;
      if (depth === 0) continue;
    } else if (!quoted && char === ',' && depth === 0) {
      rows.push(splitTop(row));
      row = '';
      continue;
    }
    row += char;
  }
  rows.push(splitTop(row));
  // A `values` list of one row is one bracketed group; a list of several is
  // one group per row, so the count of opening brackets is what tells them
  // apart (`(1,'x')` vs `(1,'x'), (2,'y')`).
  if (opened > 1) return rows;
  // A row that was cut at its first bracket is the row's cells, not the
  // bracketed group's.
  const inner = /^\(([\s\S]*)\)$/.exec(values.trim());
  return cells.length > 1 ? [cells] : [splitTop(inner?.[1] ?? values)];
}

/**
 * `insert into t select ... from generate_series(1, n)` is PostgreSQL's way of
 * writing n rows. The fixture uses it for three tables (private.player,
 * contract, bets), so each select item is evaluated for 1..n and the rows are
 * written out as a plain `values` list. A shape that does not reduce to the
 * handful of expressions already listed is left alone: the engine then rejects
 * the statement, which is what a missing feature should look like.
 */
export function valuesFromSeries(target: Target, text: string): string {
  if (isPostgres(target)) return text;
  return text.replace(
    // Both spellings of the alias: `from generate_series(1, 10) x` and
    // `from generate_series(1, 10) as x`. The id column is either the series
    // itself or one of its `||` concatenations, so the alias is the only name
    // that can stand in an item.
    /\binsert\s+into\s+(`?[\w.]+`?)\s*(\([^)]*\))?\s*\n?\s*select\b([\s\S]*?)\s+from\s+generate_series\s*\(\s*(\d+)\s*,\s*(\d+)\s*\)(?:\s+(?:as\s+)?([A-Za-z_]\w*))?/gi,
    (whole: string, table: string, named: string | undefined, body: string, from: string, to: string, alias?: string): string => {
      // A cast on the series item (`x::int as val`) names the column; only the
      // series itself is replaced.
      const items = splitTop(body ?? '').map((item) => item.trim()).filter((item) => item !== '');
      if (items.length === 0) return whole;
      const series = new RegExp(`^(?:generate_series|${alias ?? 'generate_series'})(?:\\s*::\\s*\\w+)?\\b`, 'i');
      const rows: string[] = [];
      for (let n = Number(from); n <= Number(to); n++) {
        const values = items.map((item) => {
          if (series.test(item)) return String(n);
          const concat = new RegExp(`^'((?:[^']|'')*)'\\s*\\|\\|\\s*(?:i\\b|generate_series|${alias ?? 'generate_series'})`, 'i').exec(item);
          if (concat !== null) return `'${(concat[1] ?? '').replace(/''/g, "'")}${n}'`;
          const suffix = new RegExp(`^(?:i\\b|generate_series|${alias ?? 'generate_series'})\\s*\\|\\|\\s*'((?:[^']|'')*)'$`, 'i').exec(item);
          if (suffix !== null) return `'${n}${(suffix[1] ?? '').replace(/''/g, "'")}'`;
          const times = /^(\d+)\s*\*\s*generate_series$/i.exec(item);
          if (times !== null) return String(Number(times[1]) * n);
          const date = /^'(\d{4}-\d{2}-\d{2})'$/.exec(item);
          if (date !== null) return `'${date[1]}'`;
          // `tsrange(now()::timestamp, null)` is the open interval starting
          // now; on these targets the column is text anyway.
          const range = /^tsrange\s*\(/i.test(item);
          if (range) return "current_timestamp";
          return undefined;
        });
        if (values.some((value) => value === undefined)) return whole;
        rows.push(`(${values.join(', ')})`);
      }
      // The select's own column list decides the order, so the rows are written
      // against it rather than against the table's declaration.
      const columns = named === undefined ? '' : ` ${named.trim()}`;
      return `INSERT INTO ${table}${columns} values ${rows.join(', ')}`;
    },
  );
}

/**
 * Collects `table -> primary key columns` from PostgreSQL's original text. The
 * later passes rename and reorder columns, but `convert()` runs one statement at
 * a time, so a referenced table's key is often in an earlier statement that the
 * reference can no longer see.
 */
/**
 * `timestamptz` becomes `datetime` on the targets that spell it that way, but
 * they reject the value in SQL Server's `+0000` shape (`2023-10-18
 * 12:37:59.611000`) while keeping the `+00:00` one, so the zone becomes a plain
 * `varchar` the fixture's own text fits.
 */
function widenTimestampOffset(target: Target, text: string): string {
  if (target === 'oracle') return text;
  // The default goes with the type: MySQL accepts `varchar ... default
  // (current_timestamp)` but fills it with the *date*, not the timestamp the
  // column used to hold, so a column the fixture inserts into by name is
  // better off without one.
  return text.replace(
    /(["`]?[\w]+["`]?\s+)datetime\b(?:\s+default\s+(?:now\(\)|current_timestamp|'[^']*'))?/gi,
    (_whole: string, head: string): string => `${head}varchar(40)`,
  );
}

/**
 * A partition narrows a column's type (`car_models.year` is `int`, the 2021
 * partition's is `smallint`), and the skipped `partition of` statements cannot
 * widen it back. The parent's declaration is what the fixture's own inserts
 * target, so it wins.
 */
export function widenPartitionColumns(target: Target, list: string[]): string[] {
  if (isPostgres(target)) return list;
  const types = new Map<string, string>();
  for (const statement of list) {
    const table = /\bcreate\s+table\s+(?:`?[\w.]+`?)\s*\(/i.exec(statement);
    if (table === null) continue;
    for (const line of statement.split('\n')) {
      const column = /^[\t ]+(`[^`]+`|"[^"]+"|[\w]+)[\t ]+([\w]+(?:\s*\([^)]*\))?)/.exec(line);
      if (column !== null) types.set((column[1] ?? '').replace(/[`"]/g, '').toLowerCase(), (column[2] ?? '').toLowerCase());
    }
  }
  return list.map((statement) =>
    statement.replace(
      /^([\t ]+)(`[^`]+`|"[^"]+"|[\w]+)([\t ]+)([\w]+(?:\s*\([^)]*\))?)/gm,
      (whole: string, indent: string, column: string, gap: string, type: string): string => {
        const wider = types.get(column.replace(/[`"]/g, '').toLowerCase());
        if (wider === undefined || wider === type.toLowerCase()) return whole;
        // Only a narrower numeric or character type is widened; a `not null`,
        // a default or a reference is part of the line and stays.
        if (/^(?:tinyint|smallint|int|integer|bigint|real|double|float)/.test(type.toLowerCase())
          && /^(?:tinyint|smallint|int|integer|bigint|real|double|float)/.test(wider)) {
          return `${indent}${column}${gap}${wider}`;
        }
        return whole;
      },
    ));
}

function collectPrimaryKeys(text: string): Map<string, string[]> {
  // A reference names its table the same way (`references player`), so the
  // schema qualifier is dropped on both sides: `private.player` is `player`.
  const relativeName = (name: string): string => (name.replace(/[`"]/g, '').split('.').pop() ?? '').toLowerCase();
  const keys = new Map<string, string[]>();
  // Last one wins: a later `alter table ... add primary key` retypes the key,
  // and `convert` runs the statements in order.
  const add = (name: string, columns: string): void => {
    keys.set(name.toLowerCase(), columns.split(',').map((c) => c.trim().replace(/[`"\[\]]/g, '')));
  };
  for (const statement of text.split(';')) {
    const table = /\bcreate\s+table\s+(`?[\w.]+`?)\s*\(/i.exec(statement);
    const key = /\bprimary\s+key\s*\(([^)]*)\)/i.exec(statement);
    if (table !== null && key !== null) add(relativeName(table[1] ?? ''), key[1] ?? '');
    const added = /\balter\s+table\s+(?:only\s+)?(`?[\w.]+`?)\s+add\s+(?:constraint\s+[\w`"]+\s+)?primary\s+key\s*\(([^)]*)\)/i.exec(statement);
    if (added !== null) add(relativeName(added[1] ?? ''), added[2] ?? '');
  }
  return keys;
}

/**
 * `copy t (a, b) from stdin csv delimiter '|';` is followed by its rows and a
 * `\.` terminator, not by a `;`, so the splitter hands the whole block to one
 * statement. Only PostgreSQL reads the COPY protocol: the rows are re-emitted as
 * one `insert ... values (...)` per line, which every other target parses.
 */
export function copyFromStdin(target: Target, text: string): string {
  if (isPostgres(target)) return text;
  // The splitter joins the converted statements with `;\n`, so only the first
  // one of a batch starts at the beginning of the string.
  const head = /^copy\s+((?:"[^"]+"|`[^`]+`|\[[^\]]+\]|[\w.]+))\s*\(/i.exec(text);
  if (head === null) return text;
  // The column list is scanned rather than matched: a requoted identifier may
  // hold a parenthesis (`"(inside,parens)"`), so the close is the first `)` that
  // is not inside quotes, and a regex for that backtracks catastrophically.
  const from = (head[0] ?? '').length;
  const columns: string[] = [];
  let index = from;
  while (index < text.length && text[index] !== ')') {
    if (/[\s,]/.test(text.charAt(index))) {
      index += 1;
    } else if (text[index] === '"') {
      let name = '';
      index += 1;
      while (index < text.length) {
        if (text[index] === '"' && text[index + 1] === '"') { name += '"'; index += 2; continue; }
        if (text[index] === '"') { index += 1; break; }
        name += text[index];
        index += 1;
      }
      columns.push(name);
    } else if (text[index] === '`') {
      const close = text.indexOf('`', index + 1);
      columns.push(close === -1 ? text.slice(index + 1) : text.slice(index + 1, close));
      index = close === -1 ? text.length : close + 1;
    } else if (text[index] === '[') {
      const close = text.indexOf(']', index + 1);
      columns.push(close === -1 ? text.slice(index + 1) : text.slice(index + 1, close));
      index = close === -1 ? text.length : close + 1;
    } else {
      const bare = /^[^,\s)]+/.exec(text.slice(index));
      if (bare === null) { index += 1; continue; }
      columns.push(bare[0]);
      index += bare[0].length;
    }
  }
  const tail = /^\s+from\s+stdin\s*([^\n]*)(?:\n([\s\S]*))?$/i.exec(text.slice(index + 1));
  if (tail === null) return text;
  const table = head[1] ?? '';
  const delimiter = /delimiter\s+'([^']*)'/i.exec(tail[1] ?? '')?.[1] ?? '\t';
  // The block ends at the `\.` terminator; everything after it is the next
  // statement the splitter joined on.
  const block = tail[2] ?? '';
  const stop = /^\\\.\s*$/m.exec(block);
  const rows = (stop === null ? block : block.slice(0, stop.index))
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => `(${line
      .split(delimiter)
      .map((value) => {
        const cell = value.trim();
        // `t` is the default delimiter for `COPY ... FROM stdin` without a
        // `csv`/`delimiter` clause, which is how the fixture writes it.
        return cell === '' || /^null$/i.test(cell) ? 'null' : `'${cell.replace(/'/g, "''")}'`;
      })
      .join(', ')})`);
  if (rows.length === 0) return text;
  // The names were already quoted for the target by `requote`, so the list is
  // spelled the way the target's identifiers are: `[...]` on SQL Server, the
  // source's own `"..."` spelling on Oracle, backticks elsewhere.
  const quoted = (name: string): string =>
    target === 'mssql'
      ? `[${name}]`
      : target === 'oracle'
        ? `"${name}"`
        : '`' + name + '`';
  const list = columns.length === 0 ? '' : ` (${columns.map(quoted).join(', ')})`;
  return `INSERT INTO ${table}${list} values ${rows.join(', ')}`;
}

/**
 * PostgreSQL lets `references t` omit the referenced columns, resolving them
 * from `t`'s primary key. MySQL, MariaDB, SQL Server and Oracle all require the
 * column list, so it is spelled out from the table's own primary key.
 */
function fillOmittedReferenceColumns(
  target: Target,
  text: string,
  inherited: Map<string, string[]> = new Map(),
): string {
  if (isPostgres(target)) return text;
  const keys = new Map<string, string[]>(inherited);
  for (const statement of text.split(';')) {
    const table = /create\s+table\s+`?([\w]+)`?\s*\(/i.exec(statement);
    const key = /\bprimary\s+key\s*\(([^)]*)\)/i.exec(statement);
    if (table !== null && key !== null) {
      keys.set(table[1] ?? '', (key[1] ?? '').split(',').map((c) => c.trim().replace(/`/g, '')));
    }
  }
  if (keys.size === 0) return text;
  return text.replace(/\breferences\s+(`?[\w.]+`?)(?!\s*\()/gi, (whole: string, name: string): string => {
    const key = keys.get(name.replace(/[`"]/g, '').split('.').pop()?.toLowerCase() ?? '');
    return key === undefined ? whole : `${whole} (${key.join(', ')})`;
  });
}

/**
 * MySQL and MariaDB read `col int references t(c) not null` as a syntax error:
 * where PostgreSQL allows the constraint in any order, they want the null
 * constraint first. The two are swapped so the column keeps both.
 */
function orderColumnConstraints(target: Target, text: string): string {
  if (target !== 'mysql' && target !== 'mariadb') return text;
  return text.replace(
    /(\breferences\s+[\w`"\[\]]+(?:\s*\([^)]*\))?)(\s+)(not\s+null|unique|primary\s+key)\b/gi,
    (_whole: string, reference: string, gap: string, nullity: string): string => `${nullity}${gap}${reference}`,
  );
}

/**
 * MySQL and MariaDB *parse and silently discard* a column-level
 * `references t(c)`: the table is created without the foreign key, and every
 * embedded resource that depends on it answers "Could not find a relationship".
 * The clause is therefore lifted out of the column definition and re-added as a
 * table-level constraint, which both engines honour.
 *
 *   client_id int references clients(id)
 *     -> client_id int,
 *        constraint projects_client_id_fkey foreign key (client_id) references clients(id)
 *
 * `on delete ...` / `on update ...` stay with the clause. A constraint name is
 * kept when the column definition carries one: pg_dump gives every foreign key
 * a name, and the specs embed by that name.
 */
function liftInlineReferences(target: Target, text: string): string {
  // Oracle parses a column-level `references` and creates the key, but the value
  // checks it applies differ (and a named one is simply refused), so it is
  // lifted the same way: one table-level form works everywhere.
  if (target !== 'mysql' && target !== 'mariadb' && target !== 'oracle' && target !== 'mssql') return text;
  // The closing parenthesis is not always on its own line: `message` ends
  // `recipient bigint ... references person(id));` on the last column's line,
  // and every later pass anchors on `\n)`. The straddling close is split onto
  // its own line first, which is the shape all of them expect.
  return text
    .replace(/^create\s+table\s+[\s\S]*?\n\)[\t ]*(?:;|$)/gim, (statement: string): string =>
      liftOne(target, statement));
}

/**
 * Names a table-level foreign key nobody named: PostgreSQL generates
 * `<table>_<column>_fkey` (the columns joined with `_`), and the specs embed
 * by that name (`capital_country_id_fkey`), so the same name is written into a
 * `create table` or `alter table ... add` clause that stands alone.
 */
function nameUnnamedForeignKeys(target: Target, text: string): string {
  if (isPostgres(target)) return text;
  const nameOf = (table: string, columns: string): string => {
    const bare = columns
      .split(',')
      .map((part: string) => part.trim().replace(/^[`"\[]|[\]`"]$/g, ''))
      .join('_');
    return target === 'mssql' ? `[${table}_${bare}_fkey]` : `${table}_${bare}_fkey`;
  };
  // A clause already introduced by `constraint <name>` (which may sit on the
  // line above the `foreign key`) is left as it is.
  const named = (before: string): boolean => /(?:^|[\s,])constraint[\t ]+[`"\[]?[\w]+[`"\]]?\s*$/i.test(before);
  return text
    .replace(/^create\s+table\s+[\s\S]*?\n\)[\t ]*(?:;|$)/gim, (statement: string): string => {
      const table = /^\s*create\s+table\s+(?:if\s+not\s+exists\s+)?[`"\[]?(?:[\w]+\.[`"\[]?)?([\w]+)/i.exec(statement)?.[1];
      if (table === undefined) return statement;
      return statement.replace(
        /^([\t ]*(?:,)?[\t ]*)(foreign[\t ]+key[\t ]*\(\s*([^\)]+?)\s*\))/gim,
        (whole: string, lead: string, clause: string, columns: string, offset: number): string =>
          named(statement.slice(0, offset)) ? whole : `${lead}constraint ${nameOf(table, columns)} ${clause}`,
      );
    })
    .replace(
      /^(\s*alter\s+table\s+(?:only\s+)?[`"\[]?(?:[\w]+\.[`"\[]?)?([\w]+)[\t ]+add[`"\]]?[\t ]+)(foreign[\t ]+key[\t ]*\(\s*([^\)]+?)\s*\))/gim,
      (whole: string, lead: string, table: string, clause: string, columns: string): string =>
        `${lead}constraint ${nameOf(table, columns)} ${clause}`,
    );
}
function liftOne(target: Target, statement: string): string {
  // Oracle folds an unquoted identifier to upper case and quotes with `"`.
  const quoteName = (name: string): string =>
    target === 'oracle' ? `"${name.toUpperCase()}"` : target === 'mssql' ? `[${name}]` : '`' + name + '`';
  // PostgreSQL names an unnamed foreign key `<table>_<column>_fkey`, and the
  // specs embed by that name (`capital_country_id_fkey`); the same name is
  // given here rather than each engine's generated name.
  const tableName = /^\s*create\s+table\s+(?:if\s+not\s+exists\s+)?[`"\[]?(?:[\w]+\.[`"\[]?)?([\w]+)/i.exec(statement)?.[1] ?? 'fk';
  const added: string[] = [];
  const body = statement.replace(
    // A column definition runs from its indent to the comma that ends it; the
    // reference clause, its target and its actions are the tail of that run.
    /^([\t ]+)(`[^`]+`|"[^"]+"|\[[^\]]+\]|[\w]+)([\t ]+(?:\w+(?:\([^)]*\))?[\t ]+)*?)(?:constraint\s+(`[^`]+`|"[^"]+"|\[[^\]]+\]|[\w]+)\s+)?references\s+((?:`[^`]+`|"[^"]+"|\[[^\]]+\]|[\w.]+))(?:\s*\(([^)]*)\))?([^,\n]*)(,?)[\t ]*$/gim,
    (
      _whole: string,
      indent: string,
      column: string,
      before: string,
      name: string | undefined,
      relation: string,
      columns: string | undefined,
      after: string,
      comma: string,
    ): string => {
      // MySQL needs the referenced columns spelled out; a fixture reference
      // without them names the target's key, which `id` is for every table
      // that a this shorthand is used against.
      // The referenced columns are spelled the way the target table spells
      // them: an already-quoted name keeps its quotes, a bare one is quoted
      // because the fixture's own identifiers are case-sensitive.
      const referenced = (columns ?? 'id')
        .split(',')
        .map((part: string) => part.trim())
        .map((part: string) => (/^[`"[].*[`"\]]$/.test(part) ? part : quoteName(part)))
        .join(', ');
      // Only `on delete ...` / `on update ...` belong to the reference clause;
      // `unique` / `not null` that followed it are column modifiers and go back
      // where they belong.
      const actions = after.trim().replace(/\b(?:unique|primary\s+key)\b/gi, '').trim();
      const modifiers = after.trim().replace(/\bon\s+(?:delete|update)\b[\s\S]*/i, '').replace(/\s+/g, ' ').trim();
      const columnName = column.replace(/^[`"\[]|[`"\]]$/g, '');
      const constraintName = name ?? `${tableName}_${columnName}_fkey`;
      const named = target === 'mssql' ? `[${constraintName}] ` : `${constraintName} `;
      added.push(
        `${indent}constraint ${named}foreign key (${column}) references ${relation} (${referenced})` +
          (actions === '' ? '' : ` ${actions}`),
      );
      const tail = modifiers === '' ? '' : ` ${modifiers}`;
      return `${indent}${column}${before.replace(/[\t ]+$/, '')}${tail}${comma}`;
    },
  );
  if (added.length === 0) return statement;
  // The constraints join the table's own, just before the closing parenthesis.
  return body.replace(/\n(\)[\t ]*(?:;|$))/, (_whole: string, tail: string): string => {
    return added.map((clause) => `,\n${clause}`).join('') + `\n${tail}`;
  });
}

/**
 * PostgreSQL lets a table-level constraint be declared before the columns it
 * names (`PRIMARY KEY (k1, k2)` on the first line of `compound_pk`), and MySQL
 * and MariaDB reject it with a `1064` at the `(`. Each such constraint is moved
 * to the end of the definition, where both engines look for it.
 */
function moveLeadingConstraints(target: Target, text: string): string {
  if (target !== 'mysql' && target !== 'mariadb' && target !== 'mssql' && target !== 'oracle') return text;
  return text.replace(/^create\s+table\s+[\s\S]*?\n\)[\t ]*(?:;|$)/gim, (statement: string): string => {
    const lines = statement.split('\n');
    // The scan starts after the `create table ? (` line, which is itself two
    // words and would otherwise read as a column.
    const header = lines.findIndex((line: string) => /^\s*create\s+table\b/i.test(line));
    const body = header < 0 ? 0 : header + 1;
    const isConstraint = (line: string): boolean =>
      /^[\t ]*(?:constraint|primary[\t ]+key|foreign[\t ]+key|unique|check)\b/i.test(line) &&
      !/^[\t ]*--/.test(line);
    const firstColumn = lines.findIndex(
      (line: string, index: number) =>
        index > body && !isConstraint(line) && /^[\t ]*(?:`[^`]+`|"[^"]+"|[\w]+)[\t ]+\S/.test(line),
    );
    if (firstColumn < 0) return statement;
    const leading: string[] = [];
    const kept: string[] = [];
    for (const [index, line] of lines.entries()) {
      if (index < firstColumn && isConstraint(line)) leading.push(line.trim().replace(/,$/, ''));
      else kept.push(line);
    }
    if (leading.length === 0) return statement;
    // The column before the closing parenthesis loses its comma if it had one:
    // MySQL rejects `a int,` directly before `)`.
    return kept
      .join('\n')
      .replace(/,?[\t ]*\n\)([\t ]*(?:;|$))/, (_w: string, tail: string): string =>
        `${leading.map((clause) => `,\n  ${clause}`).join('')}\n)${tail}`,
      );
  });
}

/**
 * PostgreSQL accepts a column that is both `unique` and listed in the table's
 * `primary key (...)`: the two constraints are independent, and the second is
 * redundant. Oracle refuses the table with `ORA-02261 "the unique or primary key
 * already exists in the table"`, so the redundant `unique` goes. Only a single
 * column key is handled -- a composite key's `unique` on one of its columns is a
 * different constraint and stays.
 */
function dropRedundantUnique(target: Target, text: string): string {
  if (target !== 'oracle') return text;
  return text.replace(/^create\s+table\s+[\s\S]*?\n\)[\t ]*(?:;|$)/gim, (statement: string): string => {
    const key = /\bprimary\s+key\s*\(\s*"?([\w]+)"?\s*\)/i.exec(statement);
    if (key === null) return statement;
    const column = key[1] ?? '';
    return statement.replace(
      new RegExp(`^([\\t ]*"?${column}"?[\\t ]+[^,\\n]*)\\bunique\\b`, 'im'),
      (_whole: string, before: string): string => before.replace(/[\t ]+$/, ''),
    );
  });
}

/**
 * SQL Server has no trailing `limit n`; the row count goes right after
 * `select` (`select top 1 1 from ...`). Subqueries in a view
 * (`coalesce((select 1 from t where ... limit 1), 0)`) are the fixture's way
 * of asking whether any row exists. Each `select` is scanned for a `limit`
 * at its own parenthesis depth, so an inner `limit` is not taken for the
 * outer query's.
 */
function mssqlLimitToTop(text: string): string {
  const edits: { from: number; to: number; insert: string }[] = [];
  const selects = /\bselect\b/gi;
  for (let match = selects.exec(text); match !== null; match = selects.exec(text)) {
    let depth = 0;
    let index = match.index + match[0].length;
    let found: { from: number; to: number; count: string } | null = null;
    while (index < text.length) {
      const char = text[index];
      if (char === "'") {
        index = text.indexOf("'", index + 1);
        if (index < 0) break;
      } else if (char === '(') depth += 1;
      else if (char === ')') {
        if (depth === 0) break;
        depth -= 1;
      } else if (depth === 0 && char === ';') break;
      else if (depth === 0 && /[\s)]/.test(text[index - 1] ?? ' ')) {
        const limit = /^limit[\t ]+(\d+)/i.exec(text.slice(index));
        if (limit !== null) {
          found = { from: index, to: index + limit[0].length, count: limit[1] ?? '' };
          break;
        }
      }
      index += 1;
    }
    if (found === null || /^[\t ]+top\b/i.test(text.slice(match.index + match[0].length))) continue;
    edits.push({ from: found.from, to: found.to, insert: '' });
    edits.push({
      from: match.index + match[0].length,
      to: match.index + match[0].length,
      insert: ` top ${found.count}`,
    });
  }
  let result = text;
  for (const edit of edits.sort((a, b) => b.from - a.from)) {
    result = result.slice(0, edit.from) + edit.insert + result.slice(edit.to);
  }
  return result;
}

/**
 * SQL Server has no `now()` (`'now' is not a recognized built-in function
 * name`); the current timestamp is `getdate()`.
 */
function mssqlDialect(target: Target, text: string): string {
  if (target !== 'mssql') return text;
  const rewritten = (
    text
      .replace(/\bnow\s*\(\s*\)/gi, 'getdate()')
      // SQL Server has no `true`/`false` literal (`Invalid column name 'true'`),
      // the two are its `bit` values 1 and 0. Values inside literals stay.
      .replace(/('(?:[^']|'')*')|\b(true|false)\b/gi, (_whole: string, literal: string | undefined, word: string | undefined): string =>
        literal !== undefined ? literal : word?.toLowerCase() === 'true' ? '1' : '0',
      )
      // SQL Server takes `add <column>`, where PostgreSQL writes
      // `add column <column>` (`Incorrect syntax near the keyword 'column'`).
      .replace(/\b(add)\s+column\b/gi, '$1')
      // PostgreSQL's `generated by default as identity` is SQL Server's
      // `identity(1,1)` (the `int auto_increment` the shared rewrite would
      // otherwise leave is not SQL Server syntax).
      .replace(/\bgenerated\s+(?:(?:by\s+default|always)\s+)?as\s+identity\b/gi, 'identity(1,1)')
      // `random()` is SQL Server's `rand()`.
      .replace(/\brandom\s*\(\s*\)/gi, 'rand()')
      // `datetimeoffset` reads an offset as `+hh:mm`, while PostgreSQL writes
      // `+0000` (`Conversion failed when converting date and/or time`).
      .replace(/('(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2}(?:\.\d+)?))([+-])(\d{2})(\d{2})'/g,
        (_whole: string, stamp: string, date: string, time: string, sign: string, hours: string, minutes: string): string =>
          `'${date} ${time} ${sign}${hours}:${minutes}'`)
      // `a join b using (id)` has no SQL Server spelling (`"id" is not a
      // recognized table hints option`); the join condition is spelled out.
      .replace(/\b(from\s+\(?\s*([\w."`\[\]]+)\s+join\s+([\w."`\[\]]+))\s+using\s*\(\s*([\w."`\[\]]+)\s*\)/gi,
        (_whole: string, head: string, left: string, right: string, column: string): string =>
          `${head} on ${left}.${column} = ${right}.${column}`)
      // `create or replace view` is not SQL Server syntax (`Incorrect syntax
      // near 'REPLACE'`); `create or alter view` (SQL Server 2016+) replaces
      // an existing view in both cases.
      .replace(/\bcreate\s+or\s+replace\s+view\b/gi, 'create or alter view')
      // A PostgreSQL generated column `b text GENERATED ALWAYS AS (expr)
      // STORED` is a SQL Server computed column `b AS (expr) PERSISTED`: the
      // type is inferred from the expression (`Incorrect syntax near '('`).
      .replace(/(\bgenerated[\t ]+always[\t ]+as[\t ]*\([\s\S]*?\))[\t ]*stored\b/gi, '$1 PERSISTED')
      .replace(
        /^([\t ]+\[?[\w]+\]?[\t ]+)(?:[a-z][\w]*(?:\([^)]*\))?[\t ]+)?generated[\t ]+always[\t ]+as[\t ]*\(/gim,
        '$1AS (',
      )
      // One `alter table` with several comma-led arms is a single statement in
      // PostgreSQL; SQL Server takes one arm per statement (`Incorrect syntax
      // near the keyword 'add'` on the second arm).
      .replace(/^alter\s+table\b[^;]*/gim, (statement: string): string => {
        const head = /^alter\s+table\s+[\w."`\[\]]+/i.exec(statement);
        if (head === null) return statement;
        return statement
          .replace(/,([\t ]*[\r\n]?[\t ]*[\r\n]+[\t ]*add\b)/gi, `;\n${head[0]}$1`)
          .replace(/,[\t ]*(\n\s*)?$/g, '');
      })
  );
  return mssqlLimitToTop(rewritten);
}

/**
 * Oracle spells the current timestamp `systimestamp`, and refuses a call to any
 * other function in a `default` (`ORA-04044 "procedure, function, package, or
 * type is not allowed here"`). It also rejects `add constraint` as an `alter
 * table` arm when the statement carries PostgreSQL's comma-and-more arms
 * (`ORA-01735 "invalid ALTER TABLE option"`), and has no `on update` action
 * (`ORA-03075`). Each statement becomes the form Oracle accepts.
 */
function oracleDialect(target: Target, text: string): string {
  if (target !== 'oracle') return text;
  return (
    text
      .replace(/\bnow\s*\(\s*\)/gi, 'systimestamp')
      // `uuid` becomes `raw(16)`, and a literal needs `hextoraw` (`ORA-01465
      // invalid hex number` on the dashed text).
      .replace(/'([0-9a-f]{8})-([0-9a-f]{4})-([0-9a-f]{4})-([0-9a-f]{4})-([0-9a-f]{12})'/gi, "hextoraw('$1$2$3$4$5')")
      // Oracle reads a bare `_` alias as an illegal character (`ORA-00936`
      // inside a view, `ORA-00911` in a query).
      .replace(/\)[\t ]+_(\s|$)/g, ') subq$1')
      // `on update ...` runs into the next arm; Oracle has no such action, so
      // it goes along with the action's own arguments.
      .replace(/\s+on\s+update\s+(?:set\s+null|cascade|restrict|no\s+action)\b/gi, '')
      // Oracle wants `default` before the null constraint; PostgreSQL writes
      // `not null default ''`, which it reads as `ORA-03076 unexpected item
      // DEFAULT in a column definition`.
      .replace(
        /\b(not[\t ]+null)([\t ]+)(default[\t ]+)([^,\n]+?)([\t ]*)(?=,|\n|$)/gi,
        (_whole: string, _nn: string, gap: string, def: string, value: string, tail: string): string =>
          `${def}${value}${gap}not null${tail}`,
      )
      // `alter table t add constraint a ..., add constraint b ...` has no
      // trailing comma in Oracle either.
      .replace(/,[\t ]*(\n\s*\n?|\n)?\s*$/, '')
      // One `alter table` with several comma-led `add` arms is a single
      // statement in PostgreSQL, but Oracle takes one arm per statement
      // (`ORA-01735 invalid ALTER TABLE option` on the comma).
      .replace(/^alter\s+table\b[^;]*/gim, (statement: string): string => {
        const head = /^alter\s+table\s+[\w."`\[\]]+/i.exec(statement);
        if (head === null) return statement;
        return statement.replace(/,([\t ]*[\r\n]+[\t ]*add\b)/gi, `;\n${head[0]}$1`);
      })
      // Oracle reads a string being stored into a `timestamp` through
      // `nls_date_format`, which does not carry fractional seconds, so the
      // fixture's `'2015-12-08 04:22:57.472738'` is `ORA-01843 an invalid month
      // was specified`. An explicit `to_timestamp` makes the format literal.
      // A `timestamp with time zone` literal carries its offset as `+0000`,
      // which no NLS setting reads; `to_timestamp_tz` wants `+00:00`.
      .replace(
        /'(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?)([+-]\d{2})(\d{2})'/g,
        (_whole: string, value: string, hours: string, minutes: string): string =>
          `to_timestamp_tz('${value} ${hours}:${minutes}', 'YYYY-MM-DD HH24:MI:SS.FF TZH:TZM')`,
      )
      .replace(
        /'(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?)'/g,
        (_whole: string, value: string): string => `to_timestamp('${value}', 'YYYY-MM-DD HH24:MI:SS.FF')`,
      )
      // Oracle has no `true`/`false` literal; `1`/`0` stand in for `bit`-like
      // columns (`number(1)`).
      .replace(/\btrue\b/gi, '1')
      .replace(/\bfalse\b/gi, '0')
      // PostgreSQL's `limit n` is Oracle's `fetch first n rows only`, and it
      // is valid in a scalar subquery too (`ORA-00907` / `ORA-00936` without
      // it on `(select 1 from t where … limit 1)`).
      .replace(/\blimit[\t ]+(\d+)\b/gi, 'fetch first $1 rows only')
      // Oracle takes `add <column>`, where PostgreSQL writes `add column`
      // (`ORA-03050: "COLUMN" is a reserved word`).
      .replace(/\b(add)\s+column\b/gi, '$1')
      // `random()` is not an Oracle function; `dbms_random.value` is the same
      // double in [0, 1).
      .replace(/\brandom\s*\(\s*\)/gi, 'dbms_random.value')
      // Oracle refuses `as` before a table alias (`ORA-03048: SQL reserved
      // word 'AS' is not syntactically valid following … from t as`), and the
      // keyword is optional, so it is dropped.
      .replace(/\b(from|join)\s+([\w."]+)\s+as\s+/gi, '$1 $2 ')
      // Oracle wants `generated always as identity` before the inline
      // constraints (`ORA-03076 unexpected item GENERATED`).
      .replace(
        /\b(primary[\t ]+key|unique|not[\t ]+null)([\t ]+)(generated[\t ]+(?:always|by[\t ]+default)[\t ]+as[\t ]+identity)\b/gi,
        '$3$2$1',
      )
      // `a join b using (id)` cannot be qualified in the select list on Oracle
      // (`ORA-25154`); the join condition is spelled out.
      .replace(/\b(from\s+\(?\s*([\w."`\[\]]+)\s+join\s+([\w."`\[\]]+))\s+using\s*\(\s*([\w."`\[\]]+)\s*\)/gi,
        (_whole: string, head: string, left: string, right: string, column: string): string =>
          `${head} on ${left}.${column} = ${right}.${column}`)
      // `a % b` is `mod(a, b)`: `%` is not an operator in Oracle.
      .replace(/([\w."]+)[\t ]*%[\t ]*([\w."]+)/g, 'mod($1, $2)')
  );
}

/**
 * Oracle refuses an unnamed table constraint: `constraint foreign key (a)
 * references t (b)` is read as a column called `constraint` and fails with
 * `ORA-00902 "invalid datatype"`. Every inline constraint that has no name of
 * its own is given one built from the table and its ordinal.
 */
function nameConstraintClause(target: Target, text: string): string {
  if (target !== 'oracle') return text;
  return text.replace(/^create\s+table\s+[\s\S]*?\n\)[\t ]*(?:;|$)/gim, (statement: string): string => {
    const table = /^\s*create\s+table\s+"?([\w]+)"?/i.exec(statement);
    if (table === null) return statement;
    const stem = (table[1] ?? 'constraint').toLowerCase();
    let ordinal = 0;
    return statement.replace(
      /^([\t ]*)constraint(?![\t ]+(?:"[^"]+"|\w+)[\t ]+(?:primary|foreign|unique|check)\b)([\t ]+)(primary\s+key|foreign\s+key|unique|check)\b/gim,
      (_whole: string, indent: string, gap: string, kind: string): string => {
        ordinal += 1;
        const suffix = kind.toLowerCase().replace(/\s+/g, '_');
        return `${indent}constraint ${stem}_${suffix}_${ordinal}${gap}${kind}`;
      },
    );
  });
}

/**
 * `[not] deferrable [initially (deferred|immediate)]` is PostgreSQL's
 * deferrable constraint: no target has it, and MySQL reads the words as a
 * syntax error. Dropping them keeps the constraint, which becomes immediate --
 * the behaviour every other engine has anyway.
 */
function dropDeferrable(target: Target, text: string): string {
  if (isPostgres(target)) return text;
  return text
    // A word boundary in front, so the name `deferrable_unique_constraint`
    // keeps its name: only the standalone keyword goes.
    .replace(/(?<![\w])(?:\s+(?:not\s+)?|(?<=\s))deferrable\b(?:\s+initially\s+(?:deferred|immediate))?/gi, '')
    // `partition by list (year)` on the parent leaves MySQL demanding the
    // partitions the skipped `partition of` statements would have declared.
    // Without the clause the parent is an ordinary table holding the rows.
    .replace(/\s+partition\s+by\s+(?:range|list|hash)\s*\([^)]*\)/gi, '')
    // A `json` column cannot carry a default in MySQL 8.0 (1101); `text` can,
    // and a spec that reads the column still gets its JSON body back.
    // MySQL 8.0 refuses a default on a `json` column (1101), so the default
    // goes rather than the type: a spec that reads the column still gets the
    // JSON body, and only a row inserted without the column loses it.
    .replace(/^(?=.*\bjson\b)[^\n]*\bdefault\b[^,\n]*/gim, (line: string): string => line.replace(/\s+default\b[^,\n]*/i, ''))
    // `generated by default as identity` (PostgreSQL 10+) is MySQL's
    // `auto_increment`, which has to come after the type.
    // A `primary key` may sit between the type and the clause, so everything up
    // to `generated` is kept and `auto_increment` is appended where the clause
    // started.
    .replace(/(\b(?:bigint|int|integer|smallint))((?:[\t ]+(?:not[\t ]+null|primary[\t ]+key|unique|default[\t ]+\S+))*)[\t ]+generated[\t ]+(?:(?:by[\t ]+default|always)[\t ]+)?as[\t ]+identity\b/gi, '$1$2 auto_increment')
    // MySQL and MariaDB cannot name a constraint that sits inside a column
    // definition (`parent_id int constraint parent_test references t(id)`); the
    // constraint itself is fine, only the name has to go.
    .replace(/(\b[a-z_][\w]*[\t ]+[\w()\[\], .]+?)\s+constraint\s+[\w`"\[\]]+(?=\s+references\b)/gi, '$1');
}

/**
 * MySQL reads a string literal written into a `json` column as a run of JSON
 * tokens, so `'{"foo":{"int":1}}'` arrives as several values and the row is
 * short (`ERROR 1136`). `CONVERT(... , JSON)` takes the literal as one value;
 * the row is then cut at the JSON column, so every value it keeps lines up with
 * the column it is listed under.
 */
/** Every rewrite a statement needs, in order. */
/**
 * A table name in a `truncate`/`delete` the conversion generated: a name the
 * target reads as a keyword (`json_table` on MySQL 8.0) needs its quotes back.
 */
function deleteTarget(target: Target, name: string): string {
  const bare = name.replace(/^[`"\[]|[`"\]]$/g, '');
  const reserved = RESERVED[target];
  if (reserved === undefined || !reserved.includes(bare.toLowerCase())) return name;
  return target === 'mssql' ? `[${bare}]` : target === 'oracle' ? `"${bare.toUpperCase()}"` : '`' + bare + '`';
}

/** One computed-column function of the fixture (`create function always_true(test.items) returns boolean`). */
export interface ComputedFunction {
  schema: string;
  name: string;
  table: string;
  returnType: string;
  /** The body with the row variable `$1` replaced by the key column's parameter name. */
  body: string;
}

/**
 * The schemas the PostgreSQL fixture exposes to the REST API besides `test`
 * (`public` is where `always_false(test.items)` lives: a computed column
 * outside the exposed schema is refused with 400, and no target creates it).
 */
const UNEXPOSED_SCHEMAS = new Set(['public', 'private', 'postgrest', 'v1', 'v2', 'extensions', 'test']);

/**
 * Splits a computed-column function's `create function` statement, or returns
 * `undefined` for any other statement. A computed column of the PostgreSQL
 * fixture is a function in `test` whose single argument is a table's row type
 * (`test.items`) and whose result is a scalar.
 *
 * `searchPath` is the schema an unqualified function name is created in (the
 * fixture's active `SET search_path`). It defaults to `test`, the exposed
 * schema; `always_false` is created after `SET search_path = public`, so it is
 * in `public` and not a computed column any target creates.
 */
export function computedFunction(text: string, searchPath = 'test'): ComputedFunction | undefined {
  const plain = stripComments(remembered(text));
  const head = /^\s*create\s+(?:or\s+replace\s+)?function\s+([\w."]+)\s*\(\s*([\w.\s"]+?)\s*\)\s*returns\s+([\w.]+)\b/i.exec(plain);
  if (head === null) return undefined;
  const argument = (head[2] ?? '').replace(/"/g, '');
  // The argument is a table's row type, written `schema.table` — a name with a
  // dot that is no column. A bare identifier is a scalar argument (or a row
  // type the search path resolves, which the fixture never has).
  const argumentDot = argument.lastIndexOf('.');
  if (argumentDot <= 0) return undefined;
  // The row type's schema is the exposed one (`test`); `public.items` is another
  // relation that the single-namespace targets cannot tell apart from `items`.
  const tableSchema = argument.slice(0, argumentDot).toLowerCase();
  if (tableSchema !== 'test') return undefined;
  const table = argument.slice(argumentDot + 1).toLowerCase();
  if (table === '' || UNEXPOSED_SCHEMAS.has(table)) return undefined;
  const qualified = (head[1] ?? '').replace(/"/g, '');
  const dot = qualified.lastIndexOf('.');
  // An unqualified function is created in the active search path: `test` for
  // the exposed computed columns, `public` for `always_false` (after
  // `SET search_path = public, pg_catalog`), which no target creates.
  const schema = dot < 0 ? searchPath.toLowerCase() : qualified.slice(0, dot).toLowerCase();
  if (schema !== 'test') return undefined;
  const name = (dot < 0 ? qualified : qualified.slice(dot + 1)).toLowerCase();
  if (name === table) return undefined;
  const returnType = (head[3] ?? '').toLowerCase();
  if (/^(?:setof|table|trigger|void|record|event_trigger)$/.test(returnType)) return undefined;
  // Only a `language sql` body is translated: a plpgsql body has statements of
  // its own. The body is a single `select <expression>` (no `from`), written
  // before or after the `language` clause.
  if (!/\blanguage\s+sql\b/i.test(plain)) return undefined;
  const body = /^select\s+([\s\S]+?)\s*;?\s*$/i.exec(/\bas\s+\$[a-z_]*\$\s*([\s\S]*?)\s*\$[a-z_]*\$/i.exec(plain)?.[1] ?? '');
  if (body === null) return undefined;
  const expression = (body[1] ?? '').trim();
  if (expression === '' || /\bfrom\b/i.test(expression)) return undefined;
  // Only the row variable and a boolean literal are translated. A body naming
  // another column of the row (`p_arg.path`) or calling a PostgreSQL function
  // (`to_tsvector`) would not resolve against a scalar key on the target, so it
  // is left to the ordinary function skip.
  // The parameter is the scalar primary key itself, so `$1.id` becomes the
  // bare parameter and no other field of the row can be read.
  const translated = expression.replace(/\$1\s*\.\s*/g, 'p_arg.');
  if (/p_arg\s*\.\s*(?!id\b)\w+/.test(translated)) return undefined;
  const scalarBody = translated.replace(/\bp_arg\s*\.\s*id\b/g, 'p_arg');
  if (/\b(?:to_tsvector|to_tsquery|plainto_tsquery|phraseto_tsquery|websearch_to_tsquery|ts_rank|ts_headline)\s*\(/i.test(expression)) return undefined;
  const sql = scalarBody.replace(/\btrue\b/gi, 'TRUE').replace(/\bfalse\b/gi, 'FALSE');
  return { schema, name, table, returnType, body: sql };
}

/**
 * A boolean computed column's body on SQL Server and Oracle, where `RETURN 1`
 * is not a boolean expression: a comparison is wrapped in a `CASE` yielding
 * 1/0, and a `TRUE`/`FALSE` literal is simply 1/0. `p_arg = 1` is NULL for a
 * NULL key, which the `CASE` turns into 0 — a computed column's comparison is
 * never null unless the PostgreSQL body is.
 */
function booleanBody(body: string): string {
  if (body.trim().toUpperCase() === '1' || body.trim().toUpperCase() === 'TRUE') return '1';
  if (body.trim().toUpperCase() === '0' || body.trim().toUpperCase() === 'FALSE') return '0';
  return `case when ${body} then 1 else 0 end`;
}

/** The target's primitives for a computed-column function body. */
function computedFunctionPieces(
  target: Target,
  fn: ComputedFunction,
): { type: string; parameter: string; scalar: (expression: string) => string; booleanResult: (expression: string) => string } {
  if (target === 'mssql') {
    const type = fn.returnType === 'boolean' ? 'bit' : fn.returnType === 'bigint' ? 'bigint' : 'nvarchar(4000)';
    return {
      type,
      parameter: '@p_arg',
      scalar: (expression: string): string => expression.replace(/\bp_arg\b/g, '@p_arg').replace(/\bTRUE\b/g, '1').replace(/\bFALSE\b/g, '0'),
      booleanResult: booleanBody,
    };
  }
  if (target === 'oracle') {
    // Oracle 23 has a real SQL `BOOLEAN` type: a boolean computed column
    // returns it (`RETURN p_arg = 1`, `RETURN TRUE`) so the response renders
    // `true`/`false` like PostgreSQL's `to_json`; a `number` result stays a
    // number (`anti_id`).
    const type = fn.returnType === 'boolean' ? 'boolean' : 'number';
    return {
      type,
      parameter: 'p_arg',
      scalar: (expression: string): string => expression,
      booleanResult: (body: string): string => body,
    };
  }
  const type = fn.returnType === 'boolean' ? 'tinyint(1)' : fn.returnType === 'bigint' ? 'bigint' : 'varchar(255)';
  // MySQL accepts a boolean expression as the RETURN value of a `tinyint(1)`
  // function directly (`RETURN p_arg = 1`), so no `CASE` is needed.
  return { type, parameter: 'p_arg', scalar: (expression: string): string => expression, booleanResult: (body: string): string => body };
}

/**
 * The computed-column functions of the fixture for an engine without row
 * types. Each is named `<table>__<column>` (`items__always_true`) and takes the
 * table's single-column primary key (`items.id`, a `bigint`) as `p_arg`; the
 * schema reader registers it on the table as the computed column `<column>` and
 * `computedExpression` calls it with the primary key column (`sql/select.ts`).
 */
export function computedFunctionStatements(target: Target, functions: readonly ComputedFunction[]): string[] {
  if (isPostgres(target)) return [];
  const statements: string[] = [];
  for (const fn of functions) {
    const sqlName = `${fn.table}__${fn.name}`;
    const { type, parameter, scalar, booleanResult } = computedFunctionPieces(target, fn);
    const expression = scalar(fn.body);
    const result = fn.returnType === 'boolean' ? booleanResult(expression) : expression;
    if (target === 'mssql') {
      // `RETURN 1` is not a boolean expression for a `bit` function, so the
      // body is a `CASE` returning bits (`1`/`0`) on SQL Server.
      statements.push(`CREATE FUNCTION [dbo].[${sqlName}] (${parameter} bigint) RETURNS ${type} AS BEGIN RETURN ${result}; END`);
    } else if (target === 'oracle') {
      // SQL*Plus runs a PL/SQL block on a line of its own `/`, not on the `;`
      // that ends the block. The writer joins the statements with `;`, so the
      // separating `;` is left on a comment line after the `/`.
      statements.push(
        `CREATE OR REPLACE FUNCTION ${sqlName} (${parameter} number) RETURN ${type} DETERMINISTIC IS BEGIN RETURN ${result}; END;\n/\n--`,
      );
    } else if (target === 'mysql' || target === 'mariadb') {
      statements.push(
        `CREATE FUNCTION \`${sqlName}\`(${parameter} bigint) RETURNS ${type} DETERMINISTIC NO SQL RETURN ${expression}`,
      );
    }
  }
  return statements;
}

export function convert(target: Target, text: string, primaryKeys?: Map<string, string[]>): string {
  const base = padEmptyTable(
    target,
    quoteSelfNamedColumns(
      target,
      unescapeLiteral(
        target,
        uncast(
          target,
          retype(target, requote(target, unqualify(target, remember(expandTableAsSelect(text))))),
        ),
      ),
    ),
  );
  // `truncate … cascade` is PostgreSQL's spelling; every other engine truncates
  // the one table and has no `cascade` arm.
  if (isPostgres(target)) return base;
  // MySQL and MariaDB refuse to truncate a table a foreign key still points at
  // (`ERROR 1701`), and a script redirected into the client stops at the first
  // error, so the fixture's first cascade would drop every row after it. Their
  // loads run with `foreign_key_checks = 0`, so a delete needs no order; the
  // other engines keep the truncate they can do.
  const truncateName = '((?:`[^`]+`|"[^"]+"|\\[[^\\]]+\\]|[\\w.$]+))';
  // Oracle refuses to truncate a table an enabled foreign key points at
  // (`ORA-02266`), and the fixture truncates the same parent twice (once per
  // schema) after its children hold rows. The load runs on an empty schema, so
  // the truncate is dropped there.
  const truncated = target === 'oracle'
    ? base.replace(new RegExp(`\\btruncate(?:\\s+table)?\\s+${truncateName}(?:\\s+cascade)?\\s*(?:;|$)`, 'gi'), '')
    : target === 'mysql' || target === 'mariadb'
      ? base.replace(new RegExp(`\\btruncate(?:\\s+table)?\\s+${truncateName}\\s+cascade\\b`, 'gi'), (_m: string, n: string) => `delete from ${deleteTarget(target, n)}`)
      : base.replace(new RegExp(`\\btruncate(?:\\s+table)?\\s+${truncateName}\\s+cascade\\b`, 'gi'), (_m: string, n: string) => `truncate table ${deleteTarget(target, n)}`);
  // `alter table only t` is PostgreSQL's inheritance syntax; every other
  // engine has no inheritance and reads `only` as a syntax error.
  const altered = widenTimestampOffset(
    target,
    oracleDialect(target, mssqlDialect(target, truncated.replace(/\balter\s+table\s+only\b/gi, 'alter table'))),
  );
  const widened = widenPartitionColumns(target, [altered])[0] ?? altered;
  const body = dropDeferrable(
    target,
    viewBody(target, dropRedundantUnique(target, nameConstraintClause(target, moveLeadingConstraints(target, orderColumnConstraints(target, nameUnnamedForeignKeys(target, liftInlineReferences(target, widened))))))),
  );
  // Outermost: the clause is added to `references t` exactly as the statement
  // will read on the target, so it must not run before the passes that rename a
  // constraint, quote a name or rewrite the keys being pointed at.
  // Before the COPY pass: both rewrite a whole statement into one `insert`.
  const series = valuesFromSeries(target, fillOmittedReferenceColumns(target, body, primaryKeys));
  return copyFromStdin(target, series);
}

/**
 * `create view v as ( select ... )` keeps the parentheses in PostgreSQL; MySQL,
 * MariaDB and SQL Server refuse a parenthesised view body. `encode(?, 'base64')`
 * is PostgreSQL's base64 encoder, which MySQL and MariaDB spell `to_base64`.
 */
function viewBody(target: Target, text: string): string {
  // `insert ... returning *` is PostgreSQL's `insert ... returning`: only the
  // row count reaches the client, and nothing here reads it, so the clause goes.
  text = text.replace(/\s+returning\s+[^;]*/gi, '');
  // `ROW(a, b)` is PostgreSQL's composite value: the column is text on the
  // other targets, and `(a,b)` is what PostgreSQL writes into it.
  text = text.replace(/\bROW\s*\(\s*([^()]*?)\s*\)/gi, (_w: string, inner: string) => `'(${inner.replace(/\s*,\s*/g, ',')})'`);
  // `random()` is MySQL's `rand()`; PostgreSQL's spelling is not resolvable.
  if (target === 'mysql' || target === 'mariadb') {
    text = text.replace(/\brandom\s*\(\s*\)/gi, 'rand()');
  }
  const view = /^(\s*(?:--[^\n]*\n\s*)*)create\s+(?:or\s+replace\s+)?view\s+([\w."`\[\]]+)\s+as\s*\(([\s\S]*)\)\s*$/i.exec(text);
  const base = view === null ? text : `${view[1]}create view ${view[2]} as${view[3]}`;
  if (target === 'mysql' || target === 'mariadb') {
    return base.replace(/\bencode\(([^,]+),\s*'base64'\)/gi, 'to_base64($1)');
  }
  return base;
}

export function filterFor(target: Target, list: string[]): { kept: string[]; skipped: Skipped[] } {
  const kept: string[] = [];
  const skipped: Skipped[] = [];
  const schemas = statementSchemas(list);
  for (const [index, original] of list.entries()) {
    // A statement list carries each entry's leading `--` comments, and a
    // skipped statement would leave its comment behind as a bare line. MySQL
    // reads `---` as an operator rather than a comment, so the dashes are
    // normalised to the one form every target accepts.
    // `\.` is PostgreSQL's COPY terminator: the splitter leaves it glued to
    // the statement that follows the COPY, which has already become an `insert`
    // by the time this runs.
    const text = isPostgres(target) ? original : original.replace(/^-{2,}/gm, '--').replace(/^\\\.\s*\r?\n?/, '');
    const reason = skipReason(target, text, schemas[index]);
    if (reason === undefined) kept.push(text);
    else skipped.push({ reason, text });
  }
  return { kept, skipped };
}

/**
 * The statements `filterFor` keeps, paired with the `SET search_path` schema
 * active where each one stood. A computed-column function is only a computed
 * column of the exposed schema: `always_false` is created in `public` after the
 * fixture switches the search path, so it is not re-emitted for another target.
 */
function keptStatements(target: Target, list: string[]): string[] {
  const { kept } = filterFor(target, list);
  const schemas = statementSchemas(list);
  const normalized = list.map((original) =>
    isPostgres(target) ? original : original.replace(/^-{2,}/gm, '--').replace(/^\\\.\s*\r?\n?/, ''));
  return kept.filter((text) => {
    const index = normalized.indexOf(text);
    return index < 0 || computedFunction(text, schemas[index]) === undefined;
  });
}

export function report(target: Target, skipped: Skipped[]): string {
  const counts = new Map<string, number>();
  for (const entry of skipped) counts.set(entry.reason, (counts.get(entry.reason) ?? 0) + 1);
  const rows = [...counts.entries()].sort((left, right) => right[1] - left[1]);
  return `${target}: ${rows.map(([reason, count]) => `${count} ${reason}`).join(', ')}`;
}

/**
 * Brackets every insert into an `identity` table with `IDENTITY_INSERT`, and
 * gives each one an explicit column list (SQL Server also requires that before
 * it accepts the value). Table names come from the same statement list, so the
 * two never disagree.
 */
export function identityWrap(kept: string[], converted: string): string {
  const identity = new Set<string>();
  // The identity column of each such table: an insert that leaves it out (the
  // engine fills it) must not be wrapped, because with `IDENTITY_INSERT ON`
  // SQL Server insists on an explicit value for it (`Msg 545`).
  const identityColumn = new Map<string, string>();
  const columns = new Map<string, string[]>();
  for (const text of kept) {
    const table = /create\s+table\s+([^\s(]+)/i.exec(text);
    if (table === null) continue;
    const name = table[1]!.replace(/^["`[]|["`\]]$/g, '');
    if (/identity\s*\(\s*1\s*,\s*1\s*\)/i.test(text)) {
      identity.add(name);
      const line = text.split('\n').find((l) => /identity\s*\(\s*1\s*,\s*1\s*\)/i.test(l));
      const column = /^\s*(\[[^\]]+\]|"[^"]+"|[A-Za-z_][\w$#]*)/.exec(line ?? '');
      if (column !== null) identityColumn.set(name.toLowerCase(), column[1]!.replace(/^\[|\]$/g, '').replace(/^"|"$/g, '').toLowerCase());
    }
    const names = text
      .split('\n')
      .map((line) => /^\s{2,}(\[[^\]]+\]|"[^"]+"|[A-Za-z_][\w$#]*)\s+/.exec(line))
      .flatMap((match) => (match === null ? [] : [match[1]!.replace(/^\[|\]$/g, '')]))
      .filter((column) => !/^(CONSTRAINT|PRIMARY|FOREIGN|UNIQUE|CHECK|KEY)$/i.test(column));
    if (names.length > 0) columns.set(name, names);
  }
  return converted
    .split('GO\n')
    // A statement dropped by an earlier pass leaves a bare `;` between its
    // `GO` separators (`Incorrect syntax near 'GO'`).
    .filter((batch) => !/^[\s;]*$/.test(batch))
    .map((batch) => {
      const insert = /INSERT INTO (\[?\w+\]?)(\s*\([^)]*\))?\s+VALUES/i.exec(batch);
      if (insert === null) return batch;
      const name = insert[1]!.replace(/^\[|\]$/g, '');
      if (!identity.has(name)) return batch;
      const key = identityColumn.get(name.toLowerCase());
      if (insert[2] !== undefined && key !== undefined) {
        const listed = insert[2]
          .replace(/^[\s(]+|[\s)]+$/g, '')
          .split(',')
          .map((c) => c.trim().replace(/^\[|\]$/g, '').replace(/^"|"$/g, '').toLowerCase());
        if (!listed.includes(key)) return batch;
      }
      const names = columns.get(name) ?? [];
      // `columnListPass` has usually written the list already; only an insert
      // that still lacks one is given it here.
      const listed =
        insert[2] !== undefined || names.length === 0
          ? batch
          : batch.replace(/INSERT INTO \[?\w+\]?\s+VALUES/i, `INSERT INTO ${insert[1]} (${names.join(', ')}) VALUES`);
      return `SET IDENTITY_INSERT ${insert[1]} ON;\nGO\n${listed}GO\nSET IDENTITY_INSERT ${insert[1]} OFF;\nGO\n`;
    })
    .join('GO\n');
}

/**
 * The converted insert, with no column list, is ambiguous to a parser: MySQL
 * reads `settings` as a bare word, and the JSON literal's own keys are not
 * columns. The column list is therefore spelled out from the converted
 * `create table` -- which the caller passes, since the data half carries none.
 */
export function columnListPass(target: Target, text: string, schema: string): string {
  if (isPostgres(target) || schema === '') return text;
  const columns = new Map<string, string[]>();
  for (const statement of schema.split(';')) {
    const match = /\bcreate\s+table\s+`?([\w]+)`?\s*\(/i.exec(statement);
    if (match === null) continue;
    const body = statement.slice(match.index + match[0].length, statement.lastIndexOf(')'));
    const names: string[] = [];
    let depth = 0;
    let start = 0;
    const push = (end: number): void => {
      const column = body.slice(start, end).trim();
      if (column !== '' && /^(constraint|primary\s+key|foreign\s+key|unique\b|check\b|key\b|index\b)/i.test(column) === false) {
        const name = /^(`?[^\s`(]+`?)/.exec(column);
        if (name !== null) names.push(name[1]!);
      }
    };
    for (let i = 0; i < body.length; i++) {
      const char = body[i];
      if (char === '(') depth++;
      else if (char === ')') depth--;
      else if (char === ',' && depth === 0) {
        push(i);
        start = i + 1;
      }
    }
    push(body.length);
    columns.set(match[1] ?? '', names);
  }
  if (columns.size === 0) return text;
  return text.replace(
    /\b(insert\s+into\s+`?(\w+)`?)\s*(?:\(([^)]*)\)\s*)?values\s+\(/gi,
    (whole: string, head: string, table: string, list: string | undefined): string => {
      if (list !== undefined) return whole;
      const names = columns.get(table);
      return names === undefined || names.length === 0 ? whole : `${head} (${names.join(', ')}) values (`;
    },
  );
}

/**
 * The columns a target reads as JSON, from its own converted schema. MySQL and
 * MariaDB keep `json`; Oracle and SQL Server have no such type and spell it
 * `varchar`/`clob`, which take the literal as one value already.
 */
function jsonColumnNames(target: Target, schema: string): Set<string> {
  const names = new Set<string>();
  if (target !== 'mysql' && target !== 'mariadb') return names;
  for (const statement of schema.split(';')) {
    if (!/^\s*create\s+table/i.test(statement)) continue;
    for (const line of statement.split('\n')) {
      const column = /^\s*`?([\w$-]+)`?\s+(?:cast\()?json\b/i.exec(line);
      if (column !== null) names.add(column[1] ?? '');
    }
  }
  return names;
}



/**
 * The converted schema statements, joined the way a load runs them.
 *
 * `convert()` only sees one statement, but a `references t` is resolved from
 * `t`'s primary key, which is in another statement, so the keys of the whole
 * original script are collected first and handed to every call.
 */
/**
 * The partition children of the fixture, appended to the schema once the
 * parent's own declaration is converted: each one is built from the parent's
 * columns and constraints, and filled from the parent's rows.
 */
function withPartitionTables(target: Target, kept: string[], children: string[]): string[] {
  const parents = new Map<string, string>();
  for (const text of kept) {
    const table = /^\s*create\s+table\s+((?:"[^"]+"|[\w.`]+))\s*\(/i.exec(text)?.[1];
    if (table !== undefined) parents.set(tailName(table), text);
  }
  return children
    .map((text) => {
      const child = partitionTables(remembered(text));
      if (child === undefined) return '';
      const declared = parents.get(tailName(child.parent));
      const shape = declared === undefined ? undefined : tableOf(convert(target, declared, new Map()));
      // The child's names come from the raw script, which spells the schema
      // out (`test.car_models_2021`); the parent's half is converted already.
      return unqualify(target, partitionStatements(target, child, shape));
    })
    .filter((text) => text !== '');
}

/**
 * The schema as the target reads it. A partition child is replaced by the table
 * built from its parent's declaration, which is the only statement naming the
 * parent's columns.
 */
function schemaStatements(target: Target): { sep: string; list: string[] } {
  const raw = statements(read('schema.sql'));
  const kept = keptStatements(target, raw);
  // A partition child is converted, so it comes through `filterFor` and is
  // replaced here; the parent's statement is taken from the unskipped
  // statements, which is what the child is built from.
  const partitions = raw.filter((entry) => partitionTables(entry) !== undefined);
  const rest = kept.filter((entry) => partitionTables(entry) === undefined);
  // The children are built from the parent's converted declaration already.
  const built = withPartitionTables(target, raw, partitions);
  const keys = collectPrimaryKeys([...rest, ...built].join(';\n'));
  const sep = target === 'mssql' ? ';\nGO\n' : ';\n';
  return { sep, list: [...rest.map((text) => convert(target, text, keys)), ...built] };
}

function schemaPass(target: Target): string {
  const { sep, list } = schemaStatements(target);
  const joined = list.join(sep) + ';\n';
  // Oracle and SQL Server keep constraint names in the schema namespace, so a
  // name reused by a later `alter table … add constraint` is rejected.
  return target === 'oracle' ? dedupeConstraintNames(joined, 'oracle') : joined;
}

if (process.argv[1]?.endsWith('upstream-fixtures.ts')) {
  const target = process.argv[2] as Target | undefined;
  const write = process.argv.includes('--write');
  if (target === undefined) {
    console.error('usage: tsx test/integration/upstream-fixtures.ts <target> [--write]');
    process.exit(1);
  }
  for (const file of ['schema.sql', 'data.sql']) {
    const list = statements(read(file));
    // Computed-column functions of the fixture are re-emitted in the target's
    // own syntax after the tables (`computedFunctionStatements`); the original
    // PostgreSQL definitions are never converted into the output.
    const filtered = filterFor(target, list);
    // The exposed schema's computed-column functions are re-emitted below in
    // the target's syntax; `always_false` (created in `public`) stays skipped
    // as the ordinary `create function` it is.
    const kept = keptStatements(target, list);
    const skipped = filtered.skipped;
    if (!write) continue;
    // `create view` must lead its batch on SQL Server, so every statement is
    // its own batch (pg_dump emits views after the tables that fill them).
    const sep = target === 'mssql' ? ';\nGO\n' : ';\n';
    // `convert` lifts each inline reference into a table-level constraint, so a
    // second pass over the converted statements sees every foreign key. It runs
    // as a group: a key's column type is only knowable against the statement
    // that declares the key it points at.
    const keys = collectPrimaryKeys(kept.join(';\n'));
    // A partition child is replaced by the table built from its parent, which
    // is also where the parent's rows are copied from.
    const source = file === 'schema.sql' ? statements(read(file)) : kept;
    const built = file === 'schema.sql'
      ? withPartitionTables(target, source, source.filter((text) => partitionTables(text) !== undefined))
      : [];
    const rest = file === 'schema.sql'
      ? kept.filter((text) => partitionTables(text) === undefined)
      : kept;
    const convertedList = alignForeignKeyTypes(
      target,
      // The partition children are built from the parent's *converted*
      // declaration, so a second conversion would retype Oracle's own
      // `number` as an unknown type (`varchar2(255)`).
      [...rest.map((text) => convert(target, text, keys)), ...built],
    );
    // The computed-column functions are appended after the tables (they read the
    // primary key, which their declaration names), as statements the later
    // passes leave alone: the functions already carry the target's own syntax.
    if (file === 'schema.sql') {
      const functions = exposedComputedFunctions(source);
      convertedList.push(...computedFunctionStatements(target, functions));
    }
    // `padDefaults` needs a column count, which only the converted `create
    // table` carries, so the schema is joined for the pass and then dropped.
    const columns = file === 'data.sql' ? schemaPass(target) : '';
    // The column list goes on first: `padDefaults` only knows how many values a
    // row is missing once the row has a column to be missing.
    const withColumns = columnListPass(target, convertedList.join(sep) + ';', columns);
    const padded = padDefaults(target, withColumns, columns);
    const mirrored = mirrorForeignKeyKeys(target, padded);
    // Oracle and SQL Server keep constraint names in the schema namespace, so a
    // name reused by a later `alter table ? add constraint` is rejected.
    const named = file === 'schema.sql' && target === 'oracle' ? dedupeConstraintNames(mirrored, 'oracle') : mirrored;
    // The array shapes live in the table declarations, so the data pass reads
    // them from the schema's own conversion: this is the pass that sees an
    // array type before it becomes an alias's type.
    if (file === 'data.sql') schemaPass(target);
    const converted = file === 'data.sql'
      ? cutAtArrayColumns(jsonLiteral(target, named, columns), target)
      : named;
    // SQL Server refuses an explicit value for an `identity` column unless
    // `IDENTITY_INSERT` is on *for that one table*, and only one table may
    // have it on at a time. The fixture's rows carry their ids, so every
    // insert into an identity table is bracketed individually.
    // The schema statements are the *converted* ones: `identity(1,1)` only
    // exists after `serial` was retyped, and the data file is a separate read.
    const schema = file === 'data.sql' && target === 'mssql'
      ? schemaStatements(target).list
      : [];
    const body = file === 'data.sql' && target === 'mssql' ? identityWrap(schema, converted) : converted;
    // The data file clears each table before it fills it, and the fixture's
    // tables reference each other in both directions. MySQL and MariaDB allow
    // that only with the checks off, and the setting is per connection, so it
    // has to lead the script rather than be typed into the client.
    // MySQL and MariaDB compare text case-insensitively by default, where
    // PostgreSQL compares bytes: `'xyyx'` and `'xYYx'` would be the same key,
    // a `like.xYYx` filter would also match `xyyx`, and the fixture's own
    // `simple_pk` row pair would collide on the primary key. A binary
    // collation on every table restores the byte comparison the suite expects.
    const collation = file === 'schema.sql' && (target === 'mysql' || target === 'mariadb')
      ? body.replace(/^(create table\b[\s\S]*?\n\))(;?)/gim, (_w: string, head: string, tail: string) => `${head} character set utf8mb4 collate utf8mb4_bin${tail}`)
      : body;
    const wrapped = file === 'data.sql' && (target === 'mysql' || target === 'mariadb')
      ? `set foreign_key_checks = 0;\n${collation}`
      : collation;
    const out = `${process.env.TEMP ?? '/tmp'}/upstream-${target}-${file}`;
    writeFileSync(out, `${wrapped}\n`, 'utf8');
  }
}
