/**
 * The benchmark schema: `count` tables of an ordinary OLTP shape (primary key,
 * a few scalar columns, timestamps, a nullable JSON-ish payload), with indexes
 * and foreign keys in roughly the proportions of a typical application schema.
 *
 * Engine-neutral; `ddl.ts` renders it in each engine's dialect and `seed.ts`
 * fills the rows.
 */
export type ColumnKind =
  | 'id'
  | 'int'
  | 'bigint'
  | 'varchar'
  | 'text'
  | 'boolean'
  | 'timestamp'
  | 'numeric'
  | 'uuid'
  | 'json'
  | 'fk';

export interface BenchColumn {
  name: string;
  kind: ColumnKind;
  nullable: boolean;
  /** The referenced table for an `fk` column. */
  references?: string;
}

export interface BenchIndex {
  name: string;
  columns: string[];
  unique: boolean;
}

export interface BenchTable {
  name: string;
  columns: BenchColumn[];
  indexes: BenchIndex[];
}

/** A deterministic generator so every engine (and every re-run) gets the same schema. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const WORDS = [
  'account', 'address', 'asset', 'audit', 'batch', 'billing', 'category', 'channel',
  'comment', 'contact', 'contract', 'coupon', 'device', 'document', 'event', 'export',
  'feature', 'file', 'group', 'invoice', 'item', 'job', 'label', 'ledger',
  'location', 'member', 'message', 'metric', 'note', 'notification', 'order', 'package',
  'payment', 'plan', 'policy', 'product', 'project', 'queue', 'record', 'region',
  'report', 'request', 'resource', 'review', 'role', 'rule', 'schedule', 'segment',
  'session', 'setting', 'shipment', 'snapshot', 'source', 'subscription', 'tag', 'task',
  'team', 'ticket', 'token', 'transaction', 'unit', 'user', 'vendor', 'webhook',
];

export function tableName(i: number): string {
  const a = WORDS[i % WORDS.length] ?? 'table';
  const b = WORDS[(i * 7 + Math.floor(i / WORDS.length)) % WORDS.length] ?? 'table';
  return `${a}_${b}_${String(i).padStart(3, '0')}`;
}

/**
 * - 1 in 10 tables is a parent (referenced by a foreign key, not itself one)
 * - the rest hang off the previous table (a chain) or a parent, 1 or 2 FKs
 * - every table has an index on `created_at`, 3 in 10 a unique index on `code`,
 *   and the FKs are indexed
 */
export function buildBenchSchema(count = 200): BenchTable[] {
  const random = mulberry32(0x0a11_ce);
  const tables: BenchTable[] = [];
  for (let i = 0; i < count; i++) {
    const name = tableName(i);
    const parent = i > 0 && random() < 0.1;
    const columns: BenchColumn[] = [
      { name: 'id', kind: 'id', nullable: false },
      { name: 'code', kind: 'varchar', nullable: false },
      { name: 'name', kind: 'varchar', nullable: false },
      { name: 'description', kind: 'text', nullable: true },
      { name: 'status', kind: 'int', nullable: false },
      { name: 'priority', kind: 'int', nullable: false },
      { name: 'amount', kind: 'numeric', nullable: true },
      { name: 'is_active', kind: 'boolean', nullable: false },
      { name: 'external_id', kind: 'uuid', nullable: true },
      { name: 'metadata', kind: 'json', nullable: true },
      { name: 'created_at', kind: 'timestamp', nullable: false },
      { name: 'updated_at', kind: 'timestamp', nullable: true },
    ];
    if (parent || i === 0) {
      columns.push({ name: 'parent_id', kind: 'bigint', nullable: true });
    } else {
      const owner = tables[Math.max(0, i - 1)]?.name ?? name;
      columns.push({ name: 'owner_id', kind: 'fk', nullable: false, references: owner });
      const second = Math.floor(random() * i);
      if (random() < 0.5 && second !== i - 1) {
        columns.push({ name: 'category_id', kind: 'fk', nullable: true, references: tables[second]?.name ?? owner });
      }
    }
    const indexes: BenchIndex[] = [
      { name: `${name}_created_idx`, columns: ['created_at'], unique: false },
      { name: `${name}_status_priority_idx`, columns: ['status', 'priority'], unique: false },
    ];
    if (random() < 0.3) indexes.push({ name: `${name}_code_uq`, columns: ['code'], unique: true });
    for (const col of columns) {
      if (col.kind === 'fk') indexes.push({ name: `${name}_${col.name}_idx`, columns: [col.name], unique: false });
    }
    tables.push({ name, columns, indexes });
  }
  return tables;
}

export function schemaStats(tables: BenchTable[]): { tables: number; columns: number; foreignKeys: number; indexes: number } {
  let columns = 0;
  let foreignKeys = 0;
  let indexes = 0;
  for (const table of tables) {
    columns += table.columns.length;
    foreignKeys += table.columns.filter((c) => c.kind === 'fk').length;
    indexes += table.indexes.length;
  }
  return { tables: tables.length, columns, foreignKeys, indexes };
}
