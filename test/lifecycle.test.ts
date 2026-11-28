/**
 * Regression tests for process lifetime (see `src/db/pool-timers.ts`).
 *
 * Knex's pool (tarn) keeps a ref'd timer per idle connection. If that leaked
 * into the event loop, any process that merely created an Anygrest instance —
 * a test suite, a CLI, a serverless handler — would never exit. That can only
 * be observed from a real process, so the check spawns one.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));

function runScript(source: string, timeoutMs: number): Promise<{ code: number | null; signal: NodeJS.Signals | null; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', source], {
      cwd: root,
      stdio: ['ignore', 'ignore', 'pipe'],
      timeout: timeoutMs,
    });
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
    child.on('close', (code, signal) => resolve({ code, signal, stderr }));
  });
}

describe('event loop hygiene', () => {
  it('exits by itself after using an in-memory Anygrest instance', async () => {
    const result = await runScript(
      `
      import { createAnygrest } from './src/app.ts';
      import { createSqliteKnex } from './src/db/sqlite.ts';
      import { seedDemo } from './src/demo.ts';

      const knex = createSqliteKnex();
      await seedDemo(knex);
      const anygrest = await createAnygrest({ knex, dialect: 'sqlite' });

      const response = await anygrest.app.fetch(new Request('http://localhost/posts?select=id,title,users(name)'));
      if (response.status !== 200) throw new Error('unexpected status ' + response.status);
      await response.text();
      // Keep the instance (and its pool) alive: the process must still exit.
      globalThis.anygrest = anygrest;
      `,
      20_000,
    );

    assert.equal(result.signal, null, `process had to be killed (${result.signal})\n${result.stderr}`);
    assert.equal(result.code, 0, result.stderr);
  });
});
