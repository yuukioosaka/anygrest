import type { Knex } from 'knex';

/**
 * Creates a small blog schema (`users`, `posts`, `comments`) for demos and tests.
 * Kept as a local copy of `src/demo.ts`: Next.js cannot resolve modules outside
 * its project root (including symlinked package subpaths), and the example must
 * stay runnable as a standalone project.
 */
export async function seedDemo(db: Knex, { foreignKeys = true }: { foreignKeys?: boolean } = {}): Promise<void> {
  await db.raw('PRAGMA foreign_keys = ON');

  await db.raw(`
    CREATE TABLE users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      email TEXT NOT NULL UNIQUE,
      bio TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);

  await db.raw(`
    CREATE TABLE posts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id),
      title TEXT NOT NULL,
      body TEXT,
      published INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);

  await db.raw(`
    CREATE TABLE comments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      post_id INTEGER NOT NULL REFERENCES posts(id),
      author_name TEXT NOT NULL,
      body TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);

  await db('users').insert([
    { name: 'Ada Lovelace', email: 'ada@example.com', bio: 'Analytical engines' },
    { name: 'Alan Turing', email: 'alan@example.com', bio: null },
    { name: 'Grace Hopper', email: 'grace@example.com', bio: 'Compilers' },
  ]);

  await db('posts').insert([
    { user_id: 1, title: 'Intro to PostgREST', body: 'Query your database over HTTP', published: 1 },
    { user_id: 1, title: 'Notes on SQL', body: null, published: 0 },
    { user_id: 2, title: 'On Computable Numbers', body: 'Halting problem', published: 1 },
  ]);

  await db('comments').insert([
    { post_id: 1, author_name: 'Alan', body: 'Great read!' },
    { post_id: 1, author_name: 'Grace', body: 'Very useful.' },
    { post_id: 3, author_name: 'Ada', body: 'Fascinating.' },
  ]);

  void foreignKeys;
}
