import type { Database } from '../db/knex.js';
import { caseInsensitiveKeys } from '../db/knex.js';
import type { FunctionMeta, SchemaCache } from '../db/schema.js';
import { AnygrestError, translateDbError } from '../errors.js';

export interface RpcResult {
  /** Rows of the result; a scalar call yields a single anonymous value. */
  rows: Record<string, unknown>[];
  /** `true` when the function returns a single value instead of rows. */
  scalar: boolean;
}

/**
 * Calls a function exposed at `/rpc/:name`, mirroring PostgREST.
 *
 * - `GET` resolves the arguments from the query string and `POST` from the JSON
 *   body (a body array is passed positionally, matching PostgREST).
 * - `GET` requires a `STABLE` / `IMMUTABLE` function (`PGRST101` otherwise).
 * - Scalars and single rows are returned as-is; `SETOF` / `TABLE` results are
 *   arrays, in the order the function produces them.
 */
export async function callFunction(
  database: Database,
  schema: SchemaCache,
  name: string,
  query: URLSearchParams,
  body: unknown,
  method: string,
): Promise<RpcResult> {
  const candidates = schema.functionCandidates(name);
  if (candidates.length === 0) {
    throw new AnygrestError(
      404,
      'PGRST202',
      `Could not find the function public.${name}(${queryKeys(query).join(', ')}) in the schema cache`,
      `Searched for the function public.${name} with parameters ${queryKeys(query).join(', ') || '(none)'} but no matches were found in the schema cache.`,
    );
  }

  const resolved = resolveOverload(candidates, query, body, name);
  if (resolved.function.volatile && method === 'GET') {
    throw new AnygrestError(
      405,
      'PGRST101',
      `Only GET or HEAD requests are allowed for volatile functions: ${name}`,
      null,
      'Use POST to call a VOLATILE function',
    );
  }

  // Positional `?` placeholders are rewritten by Knex for every dialect, so the
  // call site never has to know the engine's bind syntax. Only the supplied
  // arguments are bound; the trailing ones keep their database defaults.
  const supplied = resolved.args.length;
  const placeholders = resolved.function.arguments.slice(0, supplied).map((argument) => `?::${argument.type}`);
  const sql = `select * from ${database.knex.client.wrapIdentifier(name)}(${placeholders.join(', ')})`;
  const binds = resolved.args as Array<string | number | boolean | null>;

  try {
    const raw = await database.knex.raw(sql, binds);
    const rows = unwrapRows(raw).map((row) => caseInsensitiveKeys(row) as Record<string, unknown>);
    if (resolved.function.setReturning) return { rows, scalar: false };
    if (rows.length === 0) return { rows: [], scalar: !resolved.function.composite };
    if (resolved.function.composite) return { rows, scalar: false };
    // A scalar function returns a single column with the function's name.
    return { rows: rows.slice(0, 1), scalar: true };
  } catch (error) {
    throw translateDbError(error, database.dialect);
  }
}

interface ResolvedCall {
  function: FunctionMeta;
  args: unknown[];
}

/**
 * Picks the overload that every supplied argument can satisfy: named arguments
 * fill the declared argument names (PostgREST's `?arg=value` and JSON object
 * body), an array body is passed positionally.
 */
function resolveOverload(candidates: FunctionMeta[], query: URLSearchParams, body: unknown, name: string): ResolvedCall {
  const named = new Map<string, unknown>(queryKeys(query).map((key) => [key, coerce(query.get(key))]));
  let positional: unknown[] | null = null;
  if (Array.isArray(body)) {
    positional = body as unknown[];
  } else if (body && typeof body === 'object') {
    for (const [key, value] of Object.entries(body as Record<string, unknown>)) {
      named.set(key.toLowerCase(), value);
    }
  }
  const supplied = [...named.keys()];
  const matches: ResolvedCall[] = [];

  for (const candidate of candidates) {
    if (positional) {
      if (positional.length > candidate.arguments.length) continue;
      if (positional.length < candidate.arguments.length && !candidate.hasDefaults && !candidate.variadic) continue;
      matches.push({ function: candidate, args: positional });
      continue;
    }
    const known = new Set(candidate.arguments.map((argument) => argument.name).filter(Boolean));
    const unknown = supplied.filter((key) => !known.has(key));
    if (unknown.length > 0) continue;
    if (supplied.length < candidate.arguments.length && !candidate.hasDefaults && !candidate.variadic) continue;
    matches.push({
      function: candidate,
      // Only the supplied arguments are bound, so the database defaults apply to
      // the rest (passing `null` would override them).
      args: candidate.arguments
        .filter((argument) => argument.name !== null && named.has(argument.name))
        .map((argument) => named.get(argument.name!)),
    });
  }

  if (matches.length === 0) {
    throw new AnygrestError(
      404,
      'PGRST202',
      `Could not find the function public.${name}(${supplied.join(', ')}) in the schema cache`,
      'The supplied arguments do not match any overload of the function.',
    );
  }
  if (matches.length > 1) {
    const signatures = matches.map((match) => describeSignature(match.function)).join(', ');
    throw new AnygrestError(
      300,
      'PGRST203',
      'Could not choose the best candidate function between: ' + signatures,
      null,
      'Try renaming the parameters or the function itself in the database so function overloading can be resolved',
    );
  }
  return matches[0]!;
}

function describeSignature(fn: FunctionMeta): string {
  return `public.${fn.name}(${fn.arguments.map((argument) => `${argument.name ?? '?'} => ${argument.type}`).join(', ')})`;
}

/** Query-string values are always text; JSON-looking values are decoded. */
function coerce(value: string | null): unknown {
  if (value === null) return null;
  if (value.startsWith('{') || value.startsWith('[')) {
    try {
      return JSON.parse(value);
    } catch {
      return value;
    }
  }
  return value;
}

function queryKeys(query: URLSearchParams): string[] {
  return [...query.keys()].filter((key) => key !== 'select').map((key) => key.toLowerCase());
}

function unwrapRows(result: unknown): unknown[] {
  if (Array.isArray(result) && Array.isArray(result[0])) return result[0] as unknown[];
  if (result && typeof result === 'object' && Array.isArray((result as { rows?: unknown[] }).rows)) {
    return (result as { rows: unknown[] }).rows;
  }
  return Array.isArray(result) ? (result as unknown[]) : [];
}
