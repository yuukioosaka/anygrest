/**
 * An idle connection pool must not keep a short-lived process alive.
 *
 * Knex pools connections with tarn. When the first connection is created tarn
 * starts a reaping `setInterval` (`Pool._startReaping`) that never stops while
 * there is a free connection, and that interval holds a ref to the event loop.
 * A test suite, a CLI or a serverless handler that merely runs one query would
 * therefore hang on exit until `knex.destroy()` is awaited.
 *
 * The interval is reaping idle connections — housekeeping, not work — so it is
 * unref'd as soon as it appears. Requests keep the process alive through their
 * own I/O; only an otherwise-idle pool stops blocking the exit.
 *
 * Alternatively call `close()` / `knex.destroy()` when shutting down.
 */
import type { Knex } from 'knex';

interface TarnPool {
  interval?: NodeJS.Timeout | null;
}

/** Unrefs the pool's reaping interval if it exists. Safe to call repeatedly. */
export function unrefPoolInterval(knex: Knex): void {
  const client = (knex as unknown as { client?: { pool?: TarnPool } }).client;
  const interval = client?.pool?.interval;
  if (interval && typeof interval.unref === 'function') interval.unref();
}
