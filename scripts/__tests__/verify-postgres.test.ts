import { expect, test } from 'bun:test';
import { summarize, validReceipt } from '../verify-postgres.mjs';

const run = (counts: string, files = 4) =>
  summarize(`${counts}\nRan 86 tests across ${files} files. [90s]\n`);

test('requires a complete four-suite PostgreSQL result', () => {
  expect(run(' 86 pass\n 0 fail').complete).toBe(false);
  expect(run(' 86 pass\n 0 fail\n 1 fail').complete).toBe(false);
  expect(run(' 86 pass\n 0 fail\n 0 skip\n 1 skip').complete).toBe(false);
  expect(summarize(' 1 pass\n 0 fail\nRan 1 tests across 4 files.').complete).toBe(false);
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

test('release needs one fresh complete receipt for the pinned head and tree', () => {
  const pin = { head: 'a'.repeat(40), tree: 'b'.repeat(40) };
  const receipt = {
    schema_version: 1,
    suite: 'postgres',
    ...pin,
    status: 'passed',
    stage: 'complete',
    pass: 90,
    fail: 0,
    skip: 0,
    bootstrap: true,
    teardown: true
  };
  const value = JSON.stringify(receipt);
  expect(validReceipt(value, pin)).toBe(true);
  for (const change of [
    { head: pin.tree },
    { tree: pin.head },
    { pass: 1 },
    { pass: 89 },
    { pass: 88 },
    { fail: 1 },
    { skip: 1 },
    { bootstrap: false },
    { teardown: false },
    { stage: 'database' },
    { status: 'failed' },
    { schema_version: 2 }
  ])
    expect(validReceipt(JSON.stringify({ ...receipt, ...change }), pin)).toBe(false);
  for (const input of ['', value + '\n' + value, '{}', 'null'])
    expect(validReceipt(input, pin)).toBe(false);
});
