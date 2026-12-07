import { expect, test } from 'bun:test';
import { classifyAudit } from '../verify-dependency-audit';

test('a resolved advisory and an incomplete dependency scan both fail closed', () => {
  expect(classifyAudit(0, '{}')).toBe('clean');
  expect(classifyAudit(1, '{"fixture":[{"id":"synthetic-advisory"}]}')).toBe('findings');
  expect(classifyAudit(1, '{}')).toBe('incomplete');
  expect(classifyAudit(0, '[]')).toBe('incomplete');
  expect(classifyAudit(0, '{"error":"registry unavailable"}')).toBe('incomplete');
  expect(classifyAudit(1, 'registry unavailable')).toBe('incomplete');
  expect(classifyAudit(2, '{"fixture":[{"id":"synthetic-advisory"}]}')).toBe('incomplete');
});

test('the required release checks must all report success', async () => {
  const workflow = await Bun.file(
    new URL('../../.github/workflows/ci.yml', import.meta.url)
  ).text();
  const gate = workflow.match(
    /^  release-gate:\n[\s\S]*?^        run: \|\n((?:^ {10}.*\n)+)/m
  )?.[1];
  expect(gate).toBeDefined();
  const run = (env: Record<string, string>) =>
    Bun.spawnSync(['/bin/bash', '-c', gate!], { env, stdout: 'ignore', stderr: 'ignore' }).exitCode;
  const passed = { SAFETY_RESULT: 'success', BUILD_RESULT: 'success', SECURITY_RESULT: 'success' };
  expect(run(passed)).toBe(0);
  for (const job of Object.keys(passed)) {
    const missing = { ...passed } as Record<string, string>;
    delete missing[job];
    expect(run(missing)).not.toBe(0);
    for (const result of ['', 'queued', 'pending', 'cancelled', 'skipped', 'stale', 'failure']) {
      expect(run({ ...passed, [job]: result })).not.toBe(0);
    }
  }
});
