/**
 * The query-plan media type (`application/vnd.pgrst.plan`, PostgREST's
 * `MTVndPlan`, `MediaType.hs` `getPlan`).
 *
 * The format is the subtype: `vnd.pgrst.plan` and `vnd.pgrst.plan+text` are
 * the text format, `vnd.pgrst.plan+json` the JSON one. `options` is a
 * pipe-separated list of `analyze`, `verbose`, `settings`, `buffers`, `wal`
 * (PostgREST ignores unknown values and keeps the canonical order), and `for`
 * is the representation the plan is produced for (default `application/json`).
 */

export type PlanFormat = 'text' | 'json';

export type PlanOption = 'analyze' | 'verbose' | 'settings' | 'buffers' | 'wal';

/** The order PostgREST emits the options in (`getPlan`, `MediaType.hs`). */
export const PLAN_OPTIONS: readonly PlanOption[] = ['analyze', 'verbose', 'settings', 'buffers', 'wal'];

export interface PlanRequest {
  readonly format: PlanFormat;
  readonly options: readonly PlanOption[];
  /** The canonical media type the plan is produced for, e.g. `application/json`. */
  readonly for: string;
}

/**
 * A plan media type in an `Accept` entry, or `null` when the entry is not one.
 *
 * `decodePlanMediaType` mirrors `decodeMediaType`'s plan arms: the main type
 * and subtype are compared case-insensitively, and the parameters are read
 * case-insensitively (`params = fromList $ map (first T.toLower) params'`).
 */
export function decodePlanMediaType(entry: string): PlanRequest | null {
  const parsed = parseEntry(entry);
  if (parsed === null) return null;
  const { mainType, subType, params } = parsed;
  if (mainType !== 'application') return null;
  let format: PlanFormat;
  switch (subType) {
    case 'vnd.pgrst.plan':
    case 'vnd.pgrst.plan+text':
      format = 'text';
      break;
    case 'vnd.pgrst.plan+json':
      format = 'json';
      break;
    default:
      return null;
  }
  const options = PLAN_OPTIONS.filter((option) => optionList(params.get('options')).includes(option));
  const forParam = params.get('for');
  const forMedia = forParam === undefined ? 'application/json' : canonicalMediaType(forParam);
  return { format, options, for: forMedia };
}

/**
 * The `Content-Type` PostgREST sends for a plan (`toMime`, `MediaType.hs`):
 * the plan type, `for="..."`, then `options=a|b` when any, then
 * `charset=utf-8`.
 */
export function planContentType(plan: PlanRequest): string {
  const base = `application/vnd.pgrst.plan+${plan.format}`;
  const options = plan.options.length > 0 ? `; options=${plan.options.join('|')}` : '';
  return `${base}; for="${plan.for}"${options}; charset=utf-8`;
}

/**
 * `decodeMediaType'` of a `for` value, rendered as the canonical media type
 * string (`toMime`, `MediaType.hs:76-89`). Unknown types stay as written.
 */
export function canonicalMediaType(value: string): string {
  const parsed = parseEntry(value.trim());
  if (parsed === null) return value.trim().toLowerCase();
  const { mainType, subType, params } = parsed;
  const stripped = params.get('nulls') === 'stripped' || /nulls\s*=\s*"?stripped"?/i.test(value);
  switch (`${mainType}/${subType}`) {
    case 'application/json':
      return 'application/json';
    case 'application/vnd.pgrst.array+json':
    case 'application/vnd.pgrst.array':
      return stripped ? 'application/vnd.pgrst.array+json;nulls=stripped' : 'application/json';
    case 'application/vnd.pgrst.object+json':
    case 'application/vnd.pgrst.object':
      return stripped ? 'application/vnd.pgrst.object+json;nulls=stripped' : 'application/vnd.pgrst.object+json';
    case 'application/geo+json':
      return 'application/geo+json';
    case 'application/openapi+json':
      return 'application/openapi+json';
    case 'application/x-www-form-urlencoded':
      return 'application/x-www-form-urlencoded';
    case 'application/octet-stream':
      return 'application/octet-stream';
    case 'text/csv':
      return 'text/csv';
    case 'text/plain':
      return 'text/plain';
    case 'text/xml':
      return 'text/xml';
    default:
      return `${mainType}/${subType}`;
  }
}

function optionList(value: string | undefined): string[] {
  if (value === undefined || value === '') return [];
  return value
    .split('|')
    .map((option) => option.trim().toLowerCase())
    .filter((option) => option !== '');
}

/**
 * `tokenizeMediaType` (`MediaType.hs:200-213`): main type, subtype and
 * semicolon-separated key=value parameters with optional quoted values. A
 * trailing semicolon is accepted; anything after it is dropped.
 */
function parseEntry(entry: string): { mainType: string; subType: string; params: Map<string, string> } | null {
  const text = entry.trim();
  const slash = text.indexOf('/');
  if (slash <= 0) return null;
  const mainMatch = /^[A-Za-z0-9.*]+$/.exec(text.slice(0, slash).trim());
  if (mainMatch === null) return null;
  const rest = text.slice(slash + 1);
  const subSemi = rest.indexOf(';');
  const subRaw = (subSemi === -1 ? rest : rest.slice(0, subSemi)).trim();
  if (!/^[A-Za-z0-9.*+-]+$/.test(subRaw)) return null;
  const params = new Map<string, string>();
  const semi = subSemi === -1 ? -1 : slash + 1 + subSemi;
  if (semi !== -1) {
    let index = semi;
    while (index < text.length) {
      while (index < text.length && /\s/.test(text[index]!)) index += 1;
      if (text[index] !== ';') break;
      index += 1;
      while (index < text.length && /\s/.test(text[index]!)) index += 1;
      const keyMatch = /^[A-Za-z0-9-]+/.exec(text.slice(index));
      if (keyMatch === null) break;
      const key = keyMatch[0].toLowerCase();
      index += keyMatch[0].length;
      while (index < text.length && /\s/.test(text[index]!)) index += 1;
      if (text[index] !== '=') break;
      index += 1;
      while (index < text.length && /\s/.test(text[index]!)) index += 1;
      let value: string;
      if (text[index] === '"') {
        const end = text.indexOf('"', index + 1);
        if (end === -1) break;
        value = text.slice(index + 1, end);
        index = end + 1;
      } else {
        const valueMatch = /^[A-Za-z0-9|-]+/.exec(text.slice(index));
        if (valueMatch === null) break;
        value = valueMatch[0];
        index += valueMatch[0].length;
      }
      params.set(key, value);
      // A trailing semicolon ends the parameters (`P.optional $ P.try $ P.spaces *> P.char ';'`).
      while (index < text.length && /\s/.test(text[index]!)) index += 1;
      if (text[index] === ';' && text.slice(index + 1).trim() === '') break;
    }
  }
  return { mainType: mainMatch[0].toLowerCase(), subType: subRaw.toLowerCase(), params };
}
