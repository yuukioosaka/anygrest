/**
 * View key dependencies.
 *
 * PostgREST's `allViewsKeyDependencies` reads a view's `_RETURN` rule from
 * `pg_rewrite` and maps every view column to the base-table column it selects
 * (`SchemaCache.hs:800-900`). Oracle, MySQL and SQL Server have no parse tree
 * to read, only the view's SELECT text (`all_views.text_vc`,
 * `information_schema.VIEWS.VIEW_DEFINITION`, `sys.sql_modules.definition`),
 * so this module parses the select list of each view and resolves
 * `table.column` / `column` references against the catalogue. Only references
 * with a source table (`FROM t [alias]`) are kept: a view column that is an
 * expression, a literal or a select from a subquery owns no key column.
 *
 * The dependency rows have the same shape as the PostgreSQL reader produces:
 * a base table, a view, the constraint of the base table and, per key column,
 * the view columns that select it.
 */
import type { ViewKeyDependency, ViewKeyDep } from '../schema.js';

/** One key constraint of a base table: its columns in key order. */
export interface ViewKeyConstraint {
  name: string;
  table: string;
  type: ViewKeyDep;
  columns: string[];
}

/** One reference parsed from a view's select list. */
export interface ViewColumnRef {
  viewColumn: string;
  schema?: string;
  table: string;
  column: string;
}

/** One view's SELECT text as the catalogue reports it. */
export interface ViewSource {
  name: string;
  text: string;
}

const splitTopLevel = (text: string, separator: string): string[] => {
  const parts: string[] = [];
  let current = '';
  let depth = 0;
  let quote: string | null = null;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]!;
    if (quote !== null) {
      current += char;
      if (quote === '[') {
        if (char === ']') {
          if (text[index + 1] === ']') {
            current += text[index + 1]!;
            index += 1;
          } else quote = null;
        }
      } else if (char === quote) {
        if (text[index + 1] === quote) {
          current += text[index + 1]!;
          index += 1;
        } else quote = null;
      }
      continue;
    }
    if (char === '"' || char === "'" || char === '`' || char === '[') {
      quote = char;
      current += char;
      continue;
    }
    if (char === '(') depth += 1;
    if (char === ')') depth -= 1;
    if (depth === 0 && char === separator) {
      parts.push(current);
      current = '';
      continue;
    }
    current += char;
  }
  if (current !== '' || parts.length > 0) parts.push(current);
  return parts;
};

const stripParens = (text: string): string => {
  let inner = text.trim();
  for (;;) {
    if (!inner.startsWith('(') || !inner.endsWith(')')) return inner;
    let depth = 0;
    let quote: string | null = null;
    let closedAtEnd = true;
    for (let index = 0; index < inner.length; index += 1) {
      const char = inner[index]!;
      if (quote !== null) {
        if (quote === '[') {
          if (char === ']') {
            if (inner[index + 1] === ']') index += 1;
            else quote = null;
          }
        } else if (char === quote) quote = null;
        continue;
      }
      if (char === '"' || char === "'" || char === '`' || char === '[') quote = char;
      else if (char === '(') depth += 1;
      else if (char === ')') {
        depth -= 1;
        if (depth === 0 && index < inner.length - 1) {
          closedAtEnd = false;
          break;
        }
      }
    }
    if (!closedAtEnd) return inner;
    inner = inner.slice(1, -1).trim();
  }
};

const stripComments = (text: string): string =>
  text.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/--[^\n]*/g, ' ');

/**
 * SQL Server stores a view as its `CREATE VIEW ... AS <select>` statement;
 * MySQL's `VIEW_DEFINITION` and Oracle's `text_vc` are the select alone.
 */
const stripViewHeader = (text: string): string => {
  const match = /^\s*create\s+(?:or\s+(?:replace|alter)\s+)?view\s+/i.exec(text);
  if (match === null) return text;
  let depth = 0;
  let quote: string | null = null;
  for (let index = match[0].length; index < text.length; index += 1) {
    const char = text[index]!;
    if (quote !== null) {
      if (quote === '[') {
        if (char === ']') {
          if (text[index + 1] === ']') index += 1;
          else quote = null;
        }
      } else if (char === quote) {
        if (text[index + 1] === quote) index += 1;
        else quote = null;
      }
      continue;
    }
    if (char === '"' || char === "'" || char === '`' || char === '[') {
      quote = char;
      continue;
    }
    if (char === '(') {
      depth += 1;
      continue;
    }
    if (char === ')') {
      depth -= 1;
      continue;
    }
    if (depth === 0 && /\s/.test(char) && /^as\b/i.test(text.slice(index + 1)) && /\s/.test(text[index + 3] ?? ' ')) {
      return text
        .slice(index + 3)
        .replace(/;\s*go\s*$/i, '')
        .replace(/;\s*$/, '')
        .trim();
    }
  }
  return text;
};

const SQL_KEYWORDS = new Set([
  'select', 'from', 'where', 'and', 'or', 'not', 'as', 'on', 'join', 'left', 'right', 'full', 'inner', 'outer',
  'cross', 'group', 'by', 'order', 'having', 'union', 'all', 'distinct', 'case', 'when', 'then', 'else', 'end',
  'in', 'is', 'null', 'like', 'between', 'exists', 'with', 'fetch', 'first', 'rows', 'only', 'for', 'update',
  'connect', 'start', 'prior', 'minus', 'intersect', 'using', 'natural', 'lateral', 'pivot', 'unpivot',
  'top', 'percent', 'ties', 'apply', 'offset', 'next', 'window', 'over', 'partition', 'range', 'preceding',
  'following', 'current', 'row', 'desc', 'asc', 'option', 'into', 'values', 'grouping', 'sets', 'qualify',
]);

const unquote = (name: string): string => {
  const trimmed = name.trim();
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) return trimmed.slice(1, -1).replace(/\]\]/g, ']');
  if (trimmed.startsWith('`') && trimmed.endsWith('`')) return trimmed.slice(1, -1).replace(/``/g, '`');
  return trimmed.replace(/"/g, '');
};

/** An identifier as the engines write it: bare, `"quoted"`, `` `quoted` `` or `[quoted]`. */
const IDENT_SOURCE = '(?:"(?:[^"]|"")*"|`(?:[^`]|``)*`|\\[(?:[^\\]]|\\]\\])*\\]|[A-Za-z_][\\w$#]*)';
const IDENT = new RegExp(`^${IDENT_SOURCE}$`);
const DOTTED = `(?:${IDENT_SOURCE})(?:\\s*\\.\\s*(?:${IDENT_SOURCE}))?`;

const trailingAlias = (expression: string): string | undefined => {
  const trimmed = expression.trim();
  const withAs = new RegExp(`\\s+as\\s+(${IDENT_SOURCE})\\s*$`, 'i').exec(trimmed);
  if (withAs !== null) return unquote(withAs[1]!);
  if (trimmed.includes('.') || IDENT.test(trimmed)) return undefined;
  const bare = new RegExp(`[)\\]\`"\\w']\\s+(${IDENT_SOURCE})\\s*$`).exec(trimmed);
  if (bare === null) return undefined;
  const candidate = unquote(bare[1]!);
  return SQL_KEYWORDS.has(candidate.toLowerCase()) ? undefined : candidate;
};

/** The identifier a select-list expression names (`t.col`, `s.t.col`, `col`), or `undefined`. */
export function referencedColumn(
  expression: string,
): { qualifier?: string; schema?: string; column: string } | undefined {
  const withoutAlias = expression.replace(new RegExp(`\\s+as\\s+${IDENT_SOURCE}\\s*$`, 'i'), '').trim();
  const inner = stripParens(withoutAlias);
  const plain = new RegExp(`^(?:(${IDENT_SOURCE})\\s*\\.\\s*)?(?:(${IDENT_SOURCE})\\s*\\.\\s*)?(${IDENT_SOURCE})$`).exec(inner);
  if (plain !== null) {
    const first = plain[1] === undefined ? undefined : unquote(plain[1]);
    const second = plain[2] === undefined ? undefined : unquote(plain[2]);
    const column = unquote(plain[3]!);
    if (first === undefined && SQL_KEYWORDS.has(column.toLowerCase())) return undefined;
    // `s.t.col` names the schema and the table; `t.col` names the alias.
    return second === undefined ? { qualifier: first, column } : { qualifier: second, schema: first, column };
  }
  // `t.col alias`: drop a bare trailing alias and retry.
  const withAlias = new RegExp(`^(${DOTTED})\\s+(${IDENT_SOURCE})$`).exec(inner);
  if (withAlias === null) return undefined;
  const alias = unquote(withAlias[2]!);
  if (SQL_KEYWORDS.has(alias.toLowerCase())) return undefined;
  return referencedColumn(withAlias[1]!);
}

const scanQuoted = (text: string, quote: string, index: number): number => {
  const close = quote === '[' ? ']' : quote;
  for (let cursor = index + 1; cursor < text.length; cursor += 1) {
    if (text[cursor] === close) {
      if (text[cursor + 1] === close) cursor += 1;
      else return cursor;
    }
  }
  return text.length - 1;
};

/** Offset of the main SELECT inside a `WITH ... SELECT ...` statement. */
function findMainSelect(text: string): number {
  let depth = 0;
  for (let index = 3; index < text.length; index += 1) {
    const char = text[index]!;
    if (char === '"' || char === "'" || char === '`' || char === '[') {
      index = scanQuoted(text, char, index);
      continue;
    }
    if (char === '(') depth += 1;
    else if (char === ')') depth -= 1;
    else if (depth === 0 && /^select\b/i.test(text.slice(index)) && /\s/.test(text[index - 1] ?? ' ')) {
      return index + 6;
    }
  }
  return -1;
}

/** Offset of the character after the top-level keyword starting at/after `from`, or -1. */
function findTopLevelWord(text: string, from: number, pattern: RegExp): number {
  let depth = 0;
  for (let index = from; index < text.length; index += 1) {
    const char = text[index]!;
    if (char === '"' || char === "'" || char === '`' || char === '[') {
      index = scanQuoted(text, char, index);
      continue;
    }
    if (char === '(') depth += 1;
    else if (char === ')') depth -= 1;
    else if (depth === 0 && pattern.test(text.slice(index)) && /\s/.test(text[index - 1] ?? ' ')) {
      return index;
    }
  }
  return -1;
}

const FROM_KEYWORD = /^from\b/i;
const FROM_END_KEYWORD = /^(?:where|group|having|order|start|connect|union|minus|intersect|for|fetch|window|qualify|option)\b/i;

/** The select list of a view's SELECT text (the part up to its top-level FROM). */
export function selectList(text: string): string | undefined {
  const cleaned = stripViewHeader(stripComments(text)).trim();
  const lower = cleaned.toLowerCase();
  const start = lower.startsWith('with') ? findMainSelect(cleaned) : lower.startsWith('select') ? 6 : -1;
  if (start < 0) return undefined;
  const from = findTopLevelWord(cleaned, start, FROM_KEYWORD);
  if (from < 0) return undefined;
  return cleaned
    .slice(start, from)
    .trim()
    .replace(/^(?:distinct|all)\s+/i, '')
    .replace(/^top\s*(?:\(\s*\d+\s*\)|\d+)(?:\s+percent)?(?:\s+with\s+ties)?\s+/i, '')
    .trim();
}

interface Token {
  kind: 'word' | 'punct' | 'quoted';
  text: string;
}

function tokenize(clause: string): Token[] {
  const tokens: Token[] = [];
  for (let index = 0; index < clause.length; index += 1) {
    const char = clause[index]!;
    if (/\s/.test(char)) continue;
    if (char === '"' || char === '`' || char === '[') {
      const close = char === '[' ? ']' : char;
      let name = '';
      let cursor = index + 1;
      while (cursor < clause.length) {
        if (clause[cursor] === close) {
          if (clause[cursor + 1] === close) {
            name += close;
            cursor += 2;
            continue;
          }
          break;
        }
        name += clause[cursor];
        cursor += 1;
      }
      tokens.push({ kind: 'quoted', text: name });
      index = cursor;
      continue;
    }
    if (char === "'") {
      index = scanQuoted(clause, "'", index);
      tokens.push({ kind: 'quoted', text: '' });
      continue;
    }
    if (/[A-Za-z_]/.test(char)) {
      let cursor = index;
      while (cursor < clause.length && /[\w$#]/.test(clause[cursor]!)) cursor += 1;
      tokens.push({ kind: 'word', text: clause.slice(index, cursor) });
      index = cursor - 1;
      continue;
    }
    tokens.push({ kind: 'punct', text: char });
  }
  return tokens;
}

const isIdentifier = (token: Token | undefined): boolean =>
  token !== undefined && (token.kind === 'word' || (token.kind === 'quoted' && token.text !== ''));

/** Index of the `)` that closes the `(` at `open`, or the last token. */
function matchingClose(tokens: readonly Token[], open: number): number {
  let depth = 0;
  for (let index = open; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (token.kind !== 'punct') continue;
    if (token.text === '(') depth += 1;
    else if (token.text === ')') {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return tokens.length - 1;
}

/**
 * The top-level FROM sources: alias (and table name) → table. Handles
 * `FROM t a`, `FROM schema.t a`, `JOIN t b ON ...`, comma lists, the
 * parenthesised join MySQL writes (`FROM (a JOIN b ...)`) and subqueries
 * (which contribute no base table alias).
 */
export function fromSources(text: string): Map<string, { schema?: string; table: string }> {
  const sources = new Map<string, { schema?: string; table: string }>();
  const cleaned = stripViewHeader(stripComments(text));
  const lower = cleaned.toLowerCase();
  const mainSelect = lower.startsWith('with') ? findMainSelect(cleaned) : 0;
  if (mainSelect < 0) return sources;
  const fromAt = findTopLevelWord(cleaned, mainSelect, FROM_KEYWORD);
  if (fromAt < 0) return sources;
  const fromStart = fromAt + 4;
  const endAt = findTopLevelWord(cleaned, fromStart, FROM_END_KEYWORD);
  const end = endAt < 0 ? cleaned.length : endAt;
  const tokens = tokenize(cleaned.slice(fromStart, end));
  let inCondition = false;
  let skipAlias = false;
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (token.kind === 'punct' && token.text === ',') {
      inCondition = false;
      continue;
    }
    if (token.kind === 'punct' && token.text === '(') {
      const next = tokens[index + 1];
      const keyword = next?.kind === 'word' ? next.text.toLowerCase() : '';
      const subquery =
        keyword === 'select' || keyword === 'with' || (next?.kind === 'punct' && next.text === '(');
      if (subquery) {
        // The subquery contributes no base table; its alias names nothing.
        index = matchingClose(tokens, index);
        skipAlias = true;
      }
      // A parenthesised join keeps its sources at this level.
      continue;
    }
    if (inCondition) continue;
    if (token.kind === 'punct') continue;
    if (token.kind === 'word') {
      const word = token.text.toLowerCase();
      if (word === 'on') {
        inCondition = true;
        continue;
      }
      if (word === 'using') {
        const next = tokens[index + 1];
        if (next?.kind === 'punct' && next.text === '(') index = matchingClose(tokens, index + 1);
        else index += 1;
        continue;
      }
      if (
        word === 'join' || word === 'left' || word === 'right' || word === 'inner' || word === 'outer' ||
        word === 'full' || word === 'cross' || word === 'natural' || word === 'lateral' || word === 'apply'
      ) {
        inCondition = false;
        continue;
      }
      if (word === 'as') continue;
      if (SQL_KEYWORDS.has(word)) continue;
    }
    if (!isIdentifier(token)) continue;
    if (skipAlias) {
      skipAlias = false;
      continue;
    }
    let schema: string | undefined;
    let table = token.text;
    let cursor = index;
    if (tokens[cursor + 1]?.text === '.' && tokens[cursor + 2] !== undefined) {
      const second = tokens[cursor + 2]!;
      if (tokens[cursor + 3]?.text === '.' && tokens[cursor + 4] !== undefined) {
        // `db.schema.table`: the schema is the middle part.
        schema = second.text;
        table = tokens[cursor + 4]!.text;
        cursor += 4;
      } else {
        schema = token.text;
        table = second.text;
        cursor += 2;
      }
    }
    let alias = table;
    let next = tokens[cursor + 1];
    if (next?.kind === 'word' && next.text.toLowerCase() === 'as') {
      cursor += 1;
      next = tokens[cursor + 1];
    }
    if (isIdentifier(next) && (next!.kind !== 'word' || !SQL_KEYWORDS.has(next!.text.toLowerCase()))) {
      alias = next!.text;
      cursor += 1;
    }
    sources.set(alias, { schema, table });
    sources.set(alias.toLowerCase(), { schema, table });
    index = cursor;
  }
  return sources;
}

/**
 * The view column references of one view: for each select-list item that is a
 * plain column reference with a known FROM source, the base table and column.
 * `select *` / `select t.*` is expanded through `tableColumns` (SQL Server
 * keeps the star in `sys.sql_modules.definition`; MySQL and Oracle store the
 * expanded column list). A reference to a view rather than a base table is
 * resolved the same way: the view has a column of the same name.
 */
export function parseViewColumns(viewText: string, tableColumns?: ReadonlyMap<string, string[]>): ViewColumnRef[] {
  const list = selectList(viewText);
  if (list === undefined) return [];
  const sources = fromSources(viewText);
  const uniqueSources = [...new Map([...sources.values()].map((s) => [s.table, s])).values()];
  const columnsOf = (table: string): string[] | undefined => tableColumns?.get(table.toLowerCase());
  const refs: ViewColumnRef[] = [];
  for (const item of splitTopLevel(list, ',')) {
    const expression = item.trim();
    if (expression === '') continue;
    const star = /^(?:([^\s.*]+)\s*\.\s*)?\*$/.exec(expression);
    if (star !== null) {
      const qualifier = star[1] === undefined ? undefined : unquote(star[1]);
      const expanded = qualifier === undefined ? uniqueSources : [sources.get(qualifier) ?? sources.get(qualifier.toLowerCase())];
      for (const source of expanded) {
        if (source === undefined) continue;
        for (const column of columnsOf(source.table) ?? []) {
          refs.push({ viewColumn: column, ...(source.schema === undefined ? {} : { schema: source.schema }), table: source.table, column });
        }
      }
      continue;
    }
    if (/(?:^|[.\w"'`\]])\s*\*$/.test(expression)) continue;
    const alias = trailingAlias(expression);
    const ref = referencedColumn(expression);
    if (ref === undefined) continue;
    const viewColumn = unquote(alias ?? ref.column);
    let source: { schema?: string; table: string } | undefined;
    if (ref.schema !== undefined) {
      source = [...sources.values()].find(
        (s) => s.table.toLowerCase() === ref.qualifier!.toLowerCase() && s.schema !== undefined && s.schema.toLowerCase() === ref.schema!.toLowerCase(),
      );
    } else if (ref.qualifier !== undefined) {
      source = sources.get(ref.qualifier) ?? sources.get(ref.qualifier.toLowerCase());
    } else {
      if (uniqueSources.length === 1) source = uniqueSources[0];
    }
    if (source === undefined) continue;
    refs.push({ viewColumn, ...(source.schema === undefined ? {} : { schema: source.schema }), table: source.table, column: unquote(ref.column) });
  }
  return refs;
}

/**
 * Builds the `ViewKeyDependency` rows: a base table's key (primary key or
 * foreign key) is exposed by a view when every key column is selected by at
 * least one view column; `columns` lists them in key order.
 */
export function viewKeyDependencies(
  views: readonly ViewSource[],
  keys: readonly ViewKeyConstraint[],
  tableSchemas: ReadonlyMap<string, string>,
  viewSchema = '',
  tableColumns?: ReadonlyMap<string, string[]>,
): ViewKeyDependency[] {
  const deps: ViewKeyDependency[] = [];
  for (const view of views) {
    const refs = parseViewColumns(view.text, tableColumns);
    for (const key of keys) {
      const schema = tableSchemas.get(key.table.toLowerCase()) ?? viewSchema;
      const columns: Array<{ column: string; viewColumns: string[] }> = [];
      let covered = true;
      for (const keyColumn of key.columns) {
        const viewColumns = refs
          .filter(
            (ref) =>
              ref.table.toLowerCase() === key.table.toLowerCase() &&
              ref.column.toLowerCase() === keyColumn.toLowerCase() &&
              (ref.schema === undefined || ref.schema === schema),
          )
          .map((ref) => ref.viewColumn);
        if (viewColumns.length === 0) {
          covered = false;
          break;
        }
        columns.push({ column: keyColumn, viewColumns });
      }
      if (!covered || columns.length === 0) continue;
      deps.push({ baseSchema: schema, baseTable: key.table, viewTable: view.name, constraint: key.name, type: key.type, columns });
    }
  }
  return deps;
}

/** The Oracle names of the shared helpers. */
export const oracleViewKeyDependencies = viewKeyDependencies;
export type OracleKeyConstraint = ViewKeyConstraint;
export type OracleViewColumnRef = ViewColumnRef;
export const parseOracleViewColumns = parseViewColumns;