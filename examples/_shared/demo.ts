import type { Knex } from 'knex';
import type { Hono } from 'hono';
import { createAnygrest, type Anygrest, type AnygrestOptions } from '../../src/app.ts';
import { createSqliteKnex } from '../../src/db/sqlite.ts';
import { seedDemo } from '../../src/demo.ts';

/**
 * Creates an in-memory SQLite instance of anygrest with the demo schema seeded.
 * Used by the framework examples so they run without any external database.
 */
export async function createDemoAnygrest(options: AnygrestOptions = {}): Promise<Anygrest> {
  const knex = createSqliteKnex();
  await seedDemo(knex);
  return createAnygrest({ knex, dialect: 'sqlite' }, options);
}

/** Convenience wrapper used by adapters that only need `app.fetch`. */
export async function createDemoApp(): Promise<Hono> {
  const anygrest = await createDemoAnygrest();
  return anygrest.app;
}

export type { Anygrest, Hono, Knex };
export { createAnygrest, createSqliteKnex, seedDemo };
