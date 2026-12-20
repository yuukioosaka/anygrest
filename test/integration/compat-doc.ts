/**
 * Renders `docs/compatibility.md` from `docs/development/compat-matrix.json`.
 *
 *   npm run compat:probe     # measures the engines, rewrites the JSON
 *   npm run compat:doc       # this: renders the page from that JSON
 *
 * The page header claims it is generated, so it is: every table row comes from
 * a cell the probe measured. Keeping the prose in a template here, next to the
 * data it describes, is what stops the two drifting apart.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

interface Cell {
  outcome: 'ok' | 'unsupported' | 'unexpected';
  status: number;
  detail?: string;
}

interface Matrix {
  generatedAt: string;
  features: { group: string; feature: string; note?: string }[];
  engines: string[];
  cells: Record<string, Record<string, Cell>>;
}

const here = dirname(fileURLToPath(import.meta.url));
const docs = join(here, '..', '..', 'docs');
const development = join(docs, 'development');
const matrix: Matrix = JSON.parse(readFileSync(join(development, 'compat-matrix.json'), 'utf8'));

const key = (group: string, feature: string): string => `${group}\u0000${feature}`;
const cell = (feature: string, engine: string): Cell | undefined => {
  const entry = matrix.features.find((f) => f.feature === feature);
  return entry ? matrix.cells[key(entry.group, entry.feature)]?.[engine] : undefined;
};

/**
 * Why a cell says no, as a short phrase. The probe's own `detail` is what the
 * server answered, so it is quoted rather than paraphrased: a difference
 * between "refused by name" (PGRST100) and "the operator reached the engine"
 * (PGRST204) is the difference between a deliberate limitation and a crash.
 */
function reason(c: Cell): string {
  const detail = c.detail ?? '';
  if (c.status === 0) return detail;
  // `PGRST100: the 'cs' operator is not supported by mysql` -> the operator is
  // refused before it reaches the engine.
  if (/PGRST100/.test(detail)) return 'refused by name (PGRST100)';
  // `PGRST107: None of these media types are available: …` -> the answer's
  // media type is not implemented at all (same on every engine).
  if (/PGRST107/.test(detail)) return 'media type not offered (PGRST107)';
  if (/PGRST204/.test(detail)) {
    const column = /'([^']+)' column/.exec(detail)?.[1];
    return column ? `no \`${column}\` column on this engine` : 'no such column on this engine';
  }
  if (/PGRST202/.test(detail)) return 'no such routine in the fixture';
  return detail.slice(0, 60);
}

const lines: string[] = [];
const flush = (): void => {
  lines.push('');
};

lines.push('# Database compatibility');
flush();
lines.push(
  'What anygrest can do on each supported engine. **Generated** from live servers by',
  '`npm run compat:probe` (measurement) and `npm run compat:doc` (this page) on ' +
    matrix.generatedAt.slice(0, 10) +
    '; do not hand-edit.',
);
flush();
lines.push(
  '`yes` means a real request against that engine returned a successful response.',
  '`no` means the feature could not be served, and the reasons table says why. A `no` is',
  'a property of the engine or of its type system, not of a missing code path, except',
  'where the reason says otherwise. The **Explain** rows are measured with the',
  'query-plan media type enabled (`dbPlanEnabled: true`): it is served on every engine,',
  'except `options=analyze` where the engine has no analyze equivalent (Redshift, SQLite).',
);
flush();

// --- the matrix ------------------------------------------------------------
const header = ['', ...matrix.engines];
lines.push(`|${header.join(' | ')} |`);
lines.push(`| --- | ${matrix.engines.map(() => ':---:').join(' | ')} |`);

let group: string | undefined;
for (const feature of matrix.features) {
  if (feature.group !== group) {
    group = feature.group;
    lines.push(`| **${group}** | ${matrix.engines.map(() => '').join(' | ')} |`);
  }
  const marks = matrix.engines.map((engine) => {
    const c = cell(feature.feature, engine);
    if (!c) return '-';
    if (c.outcome === 'ok') return 'yes';
    if (c.outcome === 'unexpected') return '**ERROR**';
    return 'no';
  });
  lines.push(`| ${feature.feature} | ${marks.join(' | ')} |`);
}
flush();

// --- why a cell says no ----------------------------------------------------
lines.push('## Why a cell says no');
flush();
lines.push(`| feature | ${matrix.engines.join(' | ')} |`);
lines.push(`| --- | ${matrix.engines.map(() => ':---').join(' | ')} |`);
for (const feature of matrix.features) {
  const reasons = matrix.engines.map((engine) => {
    const c = cell(feature.feature, engine);
    return c && c.outcome !== 'ok' ? reason(c) : '';
  });
  if (reasons.every((r) => r === '')) continue;
  lines.push(`| ${feature.feature} | ${reasons.join(' | ')} |`);
}
flush();

// --- fixture objects a target cannot create --------------------------------
// Not a cell reason: these are fixture objects the converter skips, so a spec that
// reads one fails on a missing relation rather than on an engine limitation.
lines.push(
  '### Fixture objects a target cannot create',
  '',
  'The upstream fixture declares several objects with PostgreSQL-only DDL. The',
  'converter skips them, so the relation does not exist on that engine and a spec',
  'that reads it answers `PGRST205 Could not find the table ... in the schema',
  'cache` (or `PGRST200` for a view with no relation). None of these is a defect in',
  'the engine support: the object has no counterpart to compile to. `QuerySpec`',
  'alone reaches 20 such examples on MySQL, across the first four objects below.',
  '`infinite_recursion` is listed with them because it is skipped for the same',
  'reason, but its spec fails on the status code (200 where 500 is expected)',
  'rather than on a missing relation.',
  '',
  '| fixture object | declared as | why the target has no counterpart |',
  '| --- | --- | --- |',
  '| `projects_dump` | `create foreign table ... server import_csv` over `file_fdw` | The table *is* a CSV file read through the server\'s filesystem. MySQL, MariaDB, SQL Server and Oracle can read a file only on explicit `LOAD DATA` / `BULK INSERT` / `SQL*Loader` with a schema the fixture does not declare. |',
  '| `authors_w_entities` | `create view ... (select json_agg(id) ...)` | `json_agg` is PostgreSQL\'s aggregate-to-JSON. The targets have `JSON_ARRAYAGG` (`STRING_AGG` on SQL Server), but the view also nests a correlated `not in` over the same rows, so the body would have to be rewritten rather than translated, and only this one spec reads it. |',
  '| the 8 `partition of` children (`car_models_2021`, `car_models_default`, `car_model_sales_202101`, `car_model_sales_default`, `car_dealers_springfield`, `car_dealers_default`, `car_models_car_dealers_10to20`, `car_models_car_dealers_default`) | `create table ... partition of parent default` / `for values in (...)` | PostgreSQL declares a partition as a child table. MySQL and MariaDB declare the same split on the *parent* (`partition by range`), so a `partition of` statement has no meaning; the parent still holds every row, so the specs that read the parent pass. |',
  '| `empty_string` | `create table ... as select 1 as id, \'\'::text as string` | MySQL accepts CTAS, but an unnamed expression column is named by PostgreSQL\'s own rule; MySQL reads the empty name and fails with `1166 Incorrect column name`. |',
  '| `infinite_recursion` | `create or replace view ... as select * from itself` | The view exists only to make PostgreSQL raise `42P17`. Every target rejects the definition, and a view over the parent table instead answers 200, so the one spec that expects the error cannot match. |',
  '',
  '`empty_string` is the only one reachable with a fixture change: it would load if',
  'the converter named the literal column, but the spec then reads a column name',
  'PostgreSQL invented, so the skip is kept.',
  '',
  'One entry in a "missing table" tally is not a fixture gap at all. `faketable`',
  'deliberately does not exist -- the spec asserts the 404 -- so it appears in that',
  'tally only because the message names the schema the request resolved to. The',
  'spec expects `test.faketable`, the fixture\'s PostgreSQL schema; the same request',
  'against another engine names that engine\'s schema instead (`upstream.faketable`',
  'on MySQL, where the schema is the database). The status code and the code',
  '`PGRST205` both match; only the qualified name differs.',
);
flush();

// --- unexpected ------------------------------------------------------------
const unexpected = matrix.features.flatMap((feature) =>
  matrix.engines.flatMap((engine) => {
    const c = cell(feature.feature, engine);
    return c?.outcome === 'unexpected' ? [`| ${feature.feature} | ${engine} | ${c.status} | \`${c.detail ?? ''}\` |`] : [];
  }),
);
if (unexpected.length > 0) {
  lines.push('## Unexpected answers');
  flush();
  lines.push('These are **not** engine limitations: the request failed some other way.', '');
  lines.push('| feature | engine | status | detail |', '| --- | --- | ---: | --- |', ...unexpected);
  flush();
}

// --- notes -----------------------------------------------------------------
const notes = matrix.features.filter((f) => f.note);
if (notes.length > 0) {
  lines.push('## Notes');
  flush();
  for (const note of notes) lines.push(`- **${note.feature}** — ${note.note}`);
}

lines.push(
  '- Every engine shares the same fixture tables; the JSON / array / range columns are',
  '  created per engine in that engine\'s own spelling, so a `no` there reflects the type',
  '  system rather than the fixture.',
  '- SQLite is covered by the unit suite rather than this probe, because it needs no',
  '  server; see `development/features.md` for its per-feature behaviour.',
  '- ``refused by name (PGRST100)`` is a deliberate refusal: the operator is rejected',
  '  before a statement is built, so the answer names what the engine cannot express.',
  '  Its opposite is a 500, which this page never records as a limitation.',
);

/**
 * A value safe inside a GFM table cell. The backslash has to be escaped first:
 * escaping only the pipe turns an existing `\|` into a literal backslash
 * followed by a live column separator.
 */
function cellText(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

// --- upstream spec replay --------------------------------------------------
// `npm run spec:cross` replays the engine-independent subset of the upstream
// PostgREST spec. Portability is the whole point, so a failure here is a
// conformance bug rather than an engine limitation.
const resultsPath = join(development, 'cross-spec-results.json');
if (existsSync(resultsPath)) {
  const cross = JSON.parse(readFileSync(resultsPath, 'utf8')) as {
    generatedAt: string;
    cases: Array<{ id: string; spec: string }>;
    results: Record<string, Array<{ id: string; outcome: 'pass' | 'fail' | 'unavailable'; detail?: string }>>;
  };
  const engines = Object.keys(cross.results);
  const tally = engines.map((engine) => {
    const list = cross.results[engine] ?? [];
    const count = (o: string) => list.filter((r) => r.outcome === o).length;
    return `| ${engine} | ${count('pass')} | ${count('fail')} | ${count('unavailable')} |`;
  });
  lines.push('## Upstream spec replay');
  flush();
  lines.push(
    'The matrix above answers "can this engine do it". The table below answers a',
    'different question: does the response *match PostgREST* on that engine. It replays',
    'the engine-independent subset of the upstream spec suite',
    `(${cross.cases.length} cases, measured ${cross.generatedAt.slice(0, 10)}).`,
    '',
    '| engine | pass | fail | not applicable |',
    '| --- | ---: | ---: | ---: |',
    ...tally,
  );
  flush();
  const failures = engines.flatMap((engine) =>
    (cross.results[engine] ?? [])
      .filter((r) => r.outcome === 'fail')
      .map((r) => `| ${engine} | ${cellText(r.id)} | \`${cellText(r.detail ?? '').slice(0, 120)}\` |`),
  );
  if (failures.length > 0) {
    lines.push('| engine | case | detail |', '| --- | --- | --- |', ...failures);
    flush();
  }
}

const out = join(docs, 'compatibility.md');
writeFileSync(out, `${lines.join('\n')}\n`);
console.error(`wrote ${out}`);
