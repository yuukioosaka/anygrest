/**
 * Oracle view key dependencies.
 *
 * PostgREST's `allViewsKeyDependencies` reads a view's `_RETURN` rule from
 * `pg_rewrite` and maps every view column to the base-table column it selects
 * (`SchemaCache.hs:800-900`). Oracle has no parse tree to read, only the view's
 * SELECT text in `ALL_VIEWS.TEXT_VC`, so this module parses the select list of
 * each view and resolves `table.column` / `column` references against the
 * catalogue. Only references with a source table (`FROM t [alias]`) are kept:
 * a view column that is an expression, a literal or a select from a subquery
 * owns no key column.
 *
 * The dependency rows have the same shape as the PostgreSQL reader produces:
 * a base table, a view, the constraint of the base table and, per key column,
 * the view columns that select it.
 */
import type { ViewKeyDependency, ViewKeyDep } from '../schema.js';

/** One key constraint of a base table: its columns in key order. */
export interface OracleKeyConstraint {
  name: string;
  table: string;
  type: ViewKeyDep;
  columns: string[];
}

/** One reference parsed from a view's select list. */
export interface OracleViewColumnRef {
  viewColumn: string;
  schema?: string;
  table: string;
  column: string;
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
      if (char === quote) {
        if (text[index + 1] === quote) {
          current += text[index + 1]!;
          index += 1;
        } else quote = null;
      }
      continue;
    }
    if (char === '"' || char === "'") {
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
        if (char === quote) quote = null;
        continue;
      }
      if (char === '"' || char === "'") quote = char;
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

const SQL_KEYWORDS = new Set([
  'select', 'from', 'where', 'and', 'or', 'not', 'as', 'on', 'join', 'left', 'right', 'full', 'inner', 'outer',
  'cross', 'group', 'by', 'order', 'having', 'union', 'all', 'distinct', 'case', 'when', 'then', 'else', 'end',
  'in', 'is', 'null', 'like', 'between', 'exists', 'with', 'fetch', 'first', 'rows', 'only', 'for', 'update',
  'connect', 'start', 'prior', 'minus', 'intersect', 'using', 'natural', 'lateral', 'pivot', 'unpivot',
]);

const unquote = (name: string): string => name.replace(/"/g, '');

const trailingAlias = (expression: string): string | undefined => {
  const trimmed = expression.trim();
  const withAs = /\s+as\s+(?:"([^"]+)"|([A-Za-z_][\w$#]*))\s*$/i.exec(trimmed);
  if (withAs !== null) return withAs[1] ?? withAs[2];
  if (trimmed.includes('.') || /^(?:"[^"]+"|[A-Za-z_][\w$#]*)$/.test(trimmed)) return undefined;
  const bare = /[)\w"]\s+(?:"([^"]+)"|([A-Za-z_][\w$#]*))\s*$/.exec(trimmed);
  if (bare === null) return undefined;
  const candidate = bare[1] ?? bare[2]!;
  return SQL_KEYWORDS.has(candidate.toLowerCase()) ? undefined : candidate;
};

/** The identifier a select-list expression names (`t.col`, `col`, `"Col"`), or `undefined`. */
export function referencedColumn(expression: string): { qualifier?: string; column: string } | undefined {
  const withoutAlias = expression.replace(/\s+as\s+(?:"[^"]+"|[A-Za-z_][\w$#]*)\s*$/i, '').trim();
  const inner = stripParens(withoutAlias);
  const plain = /^(?:(?:"([^"]+)"|([A-Za-z_][\w$#]*))\s*\.\s*)?(?:"([^"]+)"|([A-Za-z_][\w$#]*))$/.exec(inner);
  if (plain !== null) {
    const qualifier = plain[1] ?? plain[2];
    const column = plain[3] ?? plain[4]!;
    if (qualifier === undefined && SQL_KEYWORDS.has(column.toLowerCase())) return undefined;
    return { qualifier, column };
  }
  // `t.col alias`: drop a bare trailing alias and retry.
  const withAlias = /^((?:"[^"]+"|[A-Za-z_][\w$#]*)(?:\s*\.\s*(?:"[^"]+"|[A-Za-z_][\w$#]*))?)\s+(?:"[^"]+"|[A-Za-z_][\w$#]*)$/.exec(inner);
  if (withAlias === null) return undefined;
  return referencedColumn(withAlias[1]!);
}

/** Offset of the main SELECT inside a `WITH ... SELECT ...` statement. */
function findMainSelect(text: string): number {
  let depth = 0;
  let quote: string | null = null;
  for (let index = 3; index < text.length; index += 1) {
    const char = text[index]!;
    if (quote !== null) {
      if (char === quote) {
        if (text[index + 1] === quote) index += 1;
        else quote = null;
      }
      continue;
    }
    if (char === '"' || char === "'") quote = char;
    else if (char === '(') depth += 1;
    else if (char === ')') depth -= 1;
    else if (depth === 0 && /^select\b/i.test(text.slice(index)) && /\s/.test(text[index - 1] ?? ' ')) {
      return index + 6;
    }
  }
  return -1;
}

/** The select list of a view's SELECT text (the part up to its top-level FROM). */
export function selectList(text: string): string | undefined {
  const cleaned = stripComments(text).trim();
  const lower = cleaned.toLowerCase();
  const start = lower.startsWith('with') ? findMainSelect(cleaned) : lower.startsWith('select') ? 6 : -1;
  if (start < 0) return undefined;
  let depth = 0;
  let quote: string | null = null;
  for (let index = start; index < cleaned.length; index += 1) {
    const char = cleaned[index]!;
    if (quote !== null) {
      if (char === quote) {
        if (cleaned[index + 1] === quote) index += 1;
        else quote = null;
      }
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (char === '(') depth += 1;
    else if (char === ')') depth -= 1;
    else if (depth === 0 && /^from\b/i.test(cleaned.slice(index)) && /\s/.test(cleaned[index - 1] ?? ' ')) {
      return cleaned
        .slice(start, index)
        .trim()
        .replace(/^(?:distinct|all)\s+/i, '')
        .trim();
    }
  }
  return undefined;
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
    if (char === '"') {
      let name = '';
      let cursor = index + 1;
      while (cursor < clause.length) {
        if (clause[cursor] === '"') {
          if (clause[cursor + 1] === '"') {
            name += '"';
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
      let cursor = index + 1;
      while (cursor < clause.length) {
        if (clause[cursor] === "'") {
          if (clause[cursor + 1] === "'") cursor += 2;
          else break;
        }
        cursor += 1;
      }
      tokens.push({ kind: 'quoted', text: '' });
      index = cursor;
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

/**
 * The top-level FROM sources: alias (and table name) → table. Handles
 * `FROM t a`, `FROM schema.t a`, `JOIN t b ON ...`, comma lists and
 * parenthesised subqueries (which contribute no base table alias).
 */
export function fromSources(text: string): Map<string, { schema?: string; table: string }> {
  const sources = new Map<string, { schema?: string; table: string }>();
  const cleaned = stripComments(text);
  const lower = cleaned.toLowerCase();
  const mainSelect = lower.startsWith('with') ? findMainSelect(cleaned) : 0;
  if (mainSelect < 0) return sources;
  let depth = 0;
  let quote: string | null = null;
  let fromStart = -1;
  for (let index = mainSelect; index < cleaned.length; index += 1) {
    const char = cleaned[index]!;
    if (quote !== null) {
      if (char === quote) {
        if (cleaned[index + 1] === quote) index += 1;
        else quote = null;
      }
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (char === '(') depth += 1;
    else if (char === ')') depth -= 1;
    else if (depth === 0 && /^from\b/i.test(cleaned.slice(index)) && /\s/.test(cleaned[index - 1] ?? ' ')) {
      fromStart = index + 4;
      break;
    }
  }
  if (fromStart < 0) return sources;
  let end = cleaned.length;
  depth = 0;
  quote = null;
  for (let index = fromStart; index < cleaned.length; index += 1) {
    const char = cleaned[index]!;
    if (quote !== null) {
      if (char === quote) {
        if (cleaned[index + 1] === quote) index += 1;
        else quote = null;
      }
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (char === '(') depth += 1;
    else if (char === ')') depth -= 1;
    else if (
      depth === 0 &&
      /^(?:where|group|having|order|start|connect|union|minus|intersect|for|fetch)\b/i.test(cleaned.slice(index)) &&
      /\s/.test(cleaned[index - 1] ?? ' ')
    ) {
      end = index;
      break;
    }
  }
  const tokens = tokenize(cleaned.slice(fromStart, end));
  let inCondition = false;
  let parenDepth = 0;
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (token.kind === 'punct' && token.text === '(') {
      parenDepth += 1;
      continue;
    }
    if (token.kind === 'punct' && token.text === ')') {
      parenDepth -= 1;
      continue;
    }
    if (parenDepth > 0) continue;
    if (token.kind === 'punct' && token.text === ',') {
      inCondition = false;
      continue;
    }
    if (token.kind !== 'word') {
      if (inCondition) continue;
      // quoted identifier as a table name (rare: `"Table"`), not an alias
      continue;
    }
    const word = token.text.toLowerCase();
    if (word === 'on') {
      inCondition = true;
      continue;
    }
    if (word === 'using') {
      inCondition = false;
      index += 1;
      continue;
    }
    if (word === 'join' || word === 'left' || word === 'right' || word === 'inner' || word === 'outer' || word === 'full' || word === 'cross' || word === 'natural' || word === 'lateral') {
      inCondition = false;
      continue;
    }
    if (inCondition || SQL_KEYWORDS.has(word)) continue;
    let schema: string | undefined;
    let table = token.text;
    if (tokens[index + 1]?.text === '.' && tokens[index + 2] !== undefined) {
      schema = token.text;
      table = tokens[index + 2]!.text;
      index += 2;
    }
    let alias = table;
    const next = tokens[index + 1];
    const isSubquery = tokens[index - 1]?.kind === 'punct' && tokens[index - 1]!.text === ')';
    if (!isSubquery && next?.kind === 'word' && !SQL_KEYWORDS.has(next.text.toLowerCase())) {
      alias = next.text;
      index += 1;
    }
    sources.set(alias, { schema, table });
    sources.set(alias.toLowerCase(), { schema, table });
  }
  return sources;
}

/**
 * The view column references of one view: for each select-list item that is a
 * plain column reference with a known FROM source, the base table and column.
 */
export function parseOracleViewColumns(viewText: string): OracleViewColumnRef[] {
  const list = selectList(viewText);
  if (list === undefined) return [];
  const sources = fromSources(viewText);
  const refs: OracleViewColumnRef[] = [];
  for (const item of splitTopLevel(list, ',')) {
    const expression = item.trim();
    if (expression === '' || /(?:^|\.)\s*\*$/.test(expression)) continue;
    const alias = trailingAlias(expression);
    const ref = referencedColumn(expression);
    if (ref === undefined) continue;
    const viewColumn = unquote(alias ?? ref.column);
    let source: { schema?: string; table: string } | undefined;
    if (ref.qualifier !== undefined) {
      source = sources.get(ref.qualifier) ?? sources.get(ref.qualifier.toLowerCase());
    } else {
      const unique = [...new Map([...sources.values()].map((s) => [s.table, s])).values()];
      if (unique.length === 1) source = unique[0];
    }
    if (source === undefined) continue;
    refs.push({ viewColumn, schema: source.schema, table: source.table, column: unquote(ref.column) });
  }
  return refs;
}

/**
 * Builds the `ViewKeyDependency` rows: a base table's key (primary key or
 * foreign key) is exposed by a view when every key column is selected by at
 * least one view column; `columns` lists them in key order.
 */
export function oracleViewKeyDependencies(
  views: readonly { name: string; text: string }[],
  keys: readonly OracleKeyConstraint[],
  tableSchemas: ReadonlyMap<string, string>,
  viewSchema = '',
): ViewKeyDependency[] {
  const deps: ViewKeyDependency[] = [];
  for (const view of views) {
    const refs = parseOracleViewColumns(view.text);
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
