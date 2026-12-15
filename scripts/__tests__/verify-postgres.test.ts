import { expect, test } from 'bun:test';
import { summarize } from '../verify-postgres.mjs';

const run = (counts: string, files = 4) =>
  summarize(`${counts}\nRan 86 tests across ${files} files. [90s]\n`);

test('requires a complete four-suite PostgreSQL result', () => {
  expect(run(' 86 pass\n 0 fail')).toEqual({ pass: 86, fail: 0, skip: 0, complete: true });
  expect(run(' 85 pass\n 1 skip\n 0 fail').complete).toBe(false);
  expect(run(' 85 pass\n 1 fail').complete).toBe(false);
  expect(run(' 85 pass\n 0 fail').complete).toBe(false);
  expect(run(' 86 pass\n 0 fail', 3).complete).toBe(false);
  expect(summarize(' 86 pass\n 0 fail').complete).toBe(false);
});

test('the CLI rejects missing Git identity through a symlink and emits only a receipt', async () => {
  const { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const dir = mkdtempSync(tmpdir() + '/db-identity-');
  try {
    mkdirSync(dir + '/scripts');
    copyFileSync(
      new URL('../verify-postgres.mjs', import.meta.url),
      dir + '/scripts/verify-postgres.mjs'
    );
    symlinkSync(dir + '/scripts/verify-postgres.mjs', dir + '/cli.mjs');
    const { exitCode, stdout } = Bun.spawnSync(['node', dir + '/cli.mjs'], {
      env: { PATH: process.env.PATH, DATABASE_URL: 'private-canary' }
    });
    expect(exitCode).toBe(1);
    expect(JSON.parse(stdout.toString())).toMatchObject({
      status: 'failed',
      stage: 'identity',
      head: null,
      tree: null
    });
    expect(stdout.toString()).not.toContain('private-canary');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
