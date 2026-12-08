import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../postgres-client.mjs', import.meta.url));

test('migration clients receive verified remote settings and credentials outside argv', () => {
  const dir = mkdtempSync(join(tmpdir(), 'postgres-client-test-'));
  try {
    writeFileSync(
      join(dir, 'psql'),
      '#!/bin/sh\nprintf "%s\\n" "$@" "$PGHOST" "$PGSSLMODE"\ntest "$PGPASSWORD" = "fixture only" && test -z "$SILO_CLIENT_URL"\n',
      { mode: 0o700 }
    );
    const loopback = Object.values(networkInterfaces())
      .flat()
      .find(entry => entry?.internal && entry.family === 'IPv4')!.address;
    for (const [target, host, query, expectedMode] of [
      ['remote', 'database.example', '', 'verify-full'],
      ['remote', 'database.example', '?sslmode=disable', 'verify-full'],
      ['local', loopback, '?sslmode=disable', 'disable']
    ] as const) {
      const run = spawnSync(process.execPath, [script, target, 'psql', '-X'], {
        env: {
          PATH: dir,
          PGSSLMODE: 'disable',
          SILO_CLIENT_URL: `postgresql://tester:fixture%20only@${host}:5432/test${query}`
        },
        encoding: 'utf8'
      });
      expect(run.status).toBe(0);
      expect(run.stdout.trim().split('\n')).toEqual(['-X', host, expectedMode]);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
