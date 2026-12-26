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

test('release review uses same-repository PR metadata with label-only operations', async () => {
  const source = await Bun.file(
    new URL('../../.github/workflows/coderabbit-scope.yml', import.meta.url)
  ).text();
  const workflow = Bun.YAML.parse(source) as {
    on: { pull_request: { types: string[] } };
    jobs: { scope: { if: string; steps: { run: string }[] } };
    permissions: Record<string, string>;
  };
  expect(Object.keys(workflow.on)).toEqual(['pull_request']);
  expect(workflow.on.pull_request.types).toContain('synchronize');
  expect(workflow.permissions).toEqual({ 'pull-requests': 'write' });
  const job = workflow.jobs.scope;
  expect(job.if).toBe('github.event.pull_request.head.repo.full_name == github.repository');
  expect(job.steps).toHaveLength(1);
  expect(job.steps[0]!.run).not.toContain('gh label create');
  expect(source).not.toContain('uses:');
});

test('parallel build checks propagate either failure and keep full release regression', async () => {
  const workflow = await Bun.file(
    new URL('../../.github/workflows/ci.yml', import.meta.url)
  ).text();
  const { jobs } = Bun.YAML.parse(workflow) as {
    jobs: {
      build: { needs?: string[]; steps: { run?: string }[] };
      'release-gate': { needs: string[] };
      'safety-regression': { steps: { run?: string; if?: string }[] };
    };
  };
  expect(jobs.build.needs).toBeUndefined();
  expect(jobs['release-gate'].needs).toContain('safety-regression');
  const database = jobs['safety-regression'].steps.find(
    step => step.run === 'bash scripts/run-regression-postgres.sh --pr'
  );
  expect(database?.if).toBe("env.RELEASE_REGRESSION == 'false'");
  const script = jobs.build.steps.find(step => step.run?.includes('test:discord-regression'))!.run;
  const run = (fail: string, release = false) =>
    Bun.spawnSync(
      [
        '/bin/bash',
        '-c',
        `
      bun() { echo "$*"; [[ "$*" != "$FAIL" ]]; }
      env() { [[ "$*" == *"scripts/validate-radio-playback.ts --offline" && "$FAIL" != radio ]]; }
      ${script}
    `
      ],
      {
        env: {
          HOME: '/tmp',
          PATH: '/usr/bin:/bin',
          FAIL: fail,
          RELEASE_REGRESSION: String(release)
        }
      }
    ).exitCode;
  expect(run('')).toBe(0);
  for (const command of [
    'run type-check',
    'lint',
    'run format:check',
    'run test:regression',
    'radio'
  ]) {
    expect(run(command)).not.toBe(0);
  }
  expect(run('', true)).toBe(0);
  expect(run('run test:discord-regression', true)).not.toBe(0);
});
