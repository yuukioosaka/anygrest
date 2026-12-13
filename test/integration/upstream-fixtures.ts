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
      const end = sql.indexOf('\n', index);
      index = end < 0 ? sql.length : end + 1;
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
      start = index;
      continue;
    }
    index += 1;
  }
  const tail = sql.slice(start).trim();
  if (tail !== '') out.push(tail);
  return out;
}

/** True when the engine is PostgreSQL, which needs no conversion at all. */
function isPostgres(target: Target): boolean {
  return target === 'postgres' || target === 'cockroachdb';
}

export function skipReason(target: Target, text: string): string | undefined {
  if (isPostgres(target)) return undefined;
  const head = text.replace(/^--[^\n]*\n/gm, '').trim().toLowerCase();
  if (head === '') return 'empty';
  // A non-ASCII identifier is one engine's spelling of a name the others quote
  // differently; it is not worth transliterating for a single table.
  if (!/^[\x00-\x7F]*$/.test(head)) return 'non-ascii identifier';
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
    ['alter default privileges', 'privilege'],
    ['grant ', 'privilege'],
    ['revoke ', 'privilege'],
    ['comment on', 'comment'],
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
  // `create table ? partition of parent for values ?` is PostgreSQL's
  // declarative partitioning. The targets partition differently (if at all),
  // and the parent table already carries the rows the specs read.
  if (/^create\s+table\b/.test(head) && /\bpartition\s+of\b/.test(head)) {
    return 'partition';
  }
  // `alter table ? rename` is PostgreSQL syntax neither SQL Server nor Oracle
  // has (both spell it `sp_rename` / `alter table ? rename column` with a
  // different arity); MySQL and MariaDB accept it as written.
  if (target !== 'mysql' && target !== 'mariadb' && head.startsWith('alter table') && /\brename\b/.test(head)) {
    return 'rename';
  }
  return undefined;
}

const TYPE_ALIASES: Record<Target, Record<string, string>> = {
  postgres: {},
  cockroachdb: {},
  mysql: {
    'timestamp without time zone': 'datetime',
    'timestamp with time zone': 'datetime',
    interval: 'varchar(64)',
    serial: 'int auto_increment',
    bigserial: 'bigint auto_increment',
    text: 'varchar(255)',
    'character varying': 'varchar(255)',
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
  },
  mariadb: {
    'timestamp without time zone': 'datetime',
    'timestamp with time zone': 'datetime',
    interval: 'varchar(64)',
    serial: 'int auto_increment',
    bigserial: 'bigint auto_increment',
    text: 'varchar(4000)',
    'character varying': 'varchar(4000)',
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
  return text.replace(/::\s*"?[a-z_][\w ]*"?(?:\s*\([\d, ]+\))?(?:\[\])?/gi, '');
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
  return text.replace(/\b(?:test|public|private|v1|v2)\.(?=[A-Za-z_"`])/gi, '');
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
  mysql: ['json_table'],
  mariadb: ['json_table'],
};

export function requote(target: Target, text: string): string {
  if (isPostgres(target)) return text;
  const reserved = RESERVED[target];
  if (reserved !== undefined && reserved.length > 0) {
    const pattern = new RegExp(`\\b(${reserved.join('|')})\\b(?!\`)`, 'gi');
    text = text.replace(pattern, (name: string): string => (target === 'mssql' ? `[${name}]` : '`' + name + '`'));
  }
  if (target === 'mssql') {
    return text.replace(/"((?:[^"]|"")+)"/g, (_whole: string, name: string) => '[' + name.replace(/""/g, '"') + ']');
  }
  if (target === 'oracle') return text;
  return text.replace(/"((?:[^"]|"")+)"/g, (_whole: string, name: string) => '`' + name.replace(/""/g, '"') + '`');
}

/** Rewrites the column types of one `create table` statement. */
export function retype(target: Target, text: string): string {
  const aliases = TYPE_ALIASES[target];
  // A statement carries the pg_dump comment that precedes it, so the head is
  // not the `create table` itself.
  if (!/^\s*create\s+table\b/im.test(text)) return text;
  return text.replace(
    // The type arm is multi-word so `double precision` is read whole: a
    // single-word arm takes the *column name* `double` and then the bare type
    // `double`, leaving `double precision` in the statement.
    // The type arm names the fixture's multi-word types explicitly and then
    // falls back to a single word, so `id bigserial primary key` yields
    // `bigserial` (a constraint keyword would otherwise be read as the type).
    /^(\s{2,})(`[^`]+`|"[^"]+"|\[[^\]]+\]|[A-Za-z_][\w]*)(\s+)(timestamp without time zone|timestamp with time zone|double precision|character varying|[A-Za-z_][\w]*)(\([\d, ]+\))?(\[\])?(?=\s|,|$)/gm,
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
      if (['primary', 'foreign', 'unique', 'constraint', 'check', 'key', 'not', 'null', 'default'].includes(lower)) {
        return whole;
      }
      // An array column has no portable spelling on any of the targets: it
      // becomes the element type, and a spec that depends on the array sees the
      // engine reject the value instead of silently getting one column of text.
      if (array !== undefined) return `${indent}${column}${gap}${aliases[lower] ?? lower}`;
      const replacement = aliases[lower];
      if (replacement === undefined) return whole;
      // A size the alias already carries wins over the declared one.
      const suffix = /\d/.test(replacement) ? '' : (size ?? '');
      return `${indent}${column}${gap}${replacement}${suffix}`;
    },
  );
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

/** Every rewrite a statement needs, in order. */
export function convert(target: Target, text: string): string {
  const base = unescapeLiteral(target, uncast(target, retype(target, requote(target, unqualify(target, text)))));
  // `truncate … cascade` is PostgreSQL's spelling; every other engine truncates
  // the one table and has no `cascade` arm.
  if (isPostgres(target)) return base;
  const truncated = base.replace(/\btruncate(?:\s+table)?\s+([\w."`\[\]]+)\s+cascade\b/gi, 'truncate table $1');
  // `alter table only t` is PostgreSQL's inheritance syntax; every other
  // engine has no inheritance and reads `only` as a syntax error.
  return truncated.replace(/\balter\s+table\s+only\b/gi, 'alter table');
}

export function filterFor(target: Target, list: string[]): { kept: string[]; skipped: Skipped[] } {
  const kept: string[] = [];
  const skipped: Skipped[] = [];
  for (const text of list) {
    const reason = skipReason(target, text);
    if (reason === undefined) kept.push(text);
    else skipped.push({ reason, text });
  }
  return { kept, skipped };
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
function identityWrap(kept: string[], converted: string): string {
  const identity = new Set<string>();
  const columns = new Map<string, string[]>();
  for (const text of kept) {
    const table = /create\s+table\s+([^\s(]+)/i.exec(text);
    if (table === null) continue;
    const name = table[1]!.replace(/^["`[]|["`\]]$/g, '');
    if (/identity\s*\(\s*1\s*,\s*1\s*\)/i.test(text)) identity.add(name);
    const names = text
      .split('\n')
      .map((line) => /^\s{2,}(\[[^\]]+\]|"[^"]+"|[A-Za-z_][\w$#]*)\s+/.exec(line))
      .flatMap((match) => (match === null ? [] : [match[1]!.replace(/^\[|\]$/g, '')]))
      .filter((column) => !/^(CONSTRAINT|PRIMARY|FOREIGN|UNIQUE|CHECK|KEY)$/i.test(column));
    if (names.length > 0) columns.set(name, names);
  }
  return converted
    .split('GO\n')
    .filter((batch) => batch.trim() !== '')
    .map((batch) => {
      const insert = /INSERT INTO (\[?\w+\]?) VALUES/.exec(batch);
      if (insert === null) return batch;
      const name = insert[1]!.replace(/^\[|\]$/g, '');
      if (!identity.has(name)) return batch;
      const names = columns.get(name) ?? [];
      const listed =
        names.length > 0
          ? batch.replace(/INSERT INTO \[?\w+\]? VALUES/, `INSERT INTO ${insert[1]} (${names.join(', ')}) VALUES`)
          : batch;
      return `SET IDENTITY_INSERT ${insert[1]} ON;\nGO\n${listed}GO\nSET IDENTITY_INSERT ${insert[1]} OFF;\nGO\n`;
    })
    .join('GO\n');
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
    const { kept, skipped } = filterFor(target, list);
    console.log(`${file}: ${list.length} statements, keeping ${kept.length}, skipping ${skipped.length}`);
    console.log(`  ${report(target, skipped)}`);
    if (!write) continue;
    // `create view` must lead its batch on SQL Server, so every statement is
    // its own batch (pg_dump emits views after the tables that fill them).
    const sep = target === 'mssql' ? ';\nGO\n' : ';\n';
    const convertedList = kept.map((text) => convert(target, text));
    const converted = convertedList.join(sep) + ';';
    // SQL Server refuses an explicit value for an `identity` column unless
    // `IDENTITY_INSERT` is on *for that one table*, and only one table may
    // have it on at a time. The fixture's rows carry their ids, so every
    // insert into an identity table is bracketed individually.
    // The schema statements are the *converted* ones: `identity(1,1)` only
    // exists after `serial` was retyped, and the data file is a separate read.
    const schema = file === 'data.sql' && target === 'mssql'
      ? statements(read('schema.sql')).flatMap((text) => filterFor(target, [text]).kept).map((text) => convert(target, text))
      : [];
    const body = file === 'data.sql' && target === 'mssql' ? identityWrap(schema, converted) : converted;
    const out = `${process.env.TEMP ?? '/tmp'}/upstream-${target}-${file}`;
    writeFileSync(out, `${body}\n`, 'utf8');
    console.log(`  wrote ${out}`);
  }
}
