import { spawnSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const env = { PATH: process.env.PATH, HOME: process.env.HOME, HUSKY: '0', CI: 'true' };

function run(command, args, cwd = root, input) {
  const result = spawnSync(command, args, { cwd, env, input, maxBuffer: 64 * 1024 * 1024 });
  if (result.status !== 0) throw new Error(command);
  return result.stdout;
}

function identity() {
  const git = (...args) => run('git', args).toString().trim();
  const [head, tree] = git('rev-parse', 'HEAD', 'HEAD^{tree}').split('\n');
  if (![head, tree].every(id => /^[0-9a-f]{40}$/.test(id)) || git('status', '--porcelain'))
    throw new Error('identity');
  return { head, tree };
}

export function summarize(log) {
  const count = label => Number(log.match(new RegExp('^ +(\\d+) ' + label + '$', 'm'))?.[1]);
  const pass = count('pass');
  const fail = count('fail');
  const summary = log.match(/^Ran (\d+) tests across 4 files\./m);
  const skip = summary ? count('skip') || 0 : null;
  const complete =
    Number(summary?.[1]) === pass + fail + skip && pass > 0 && fail === 0 && skip === 0;
  return { pass, fail, skip, complete };
}

function verify() {
  const receipt = {
    schema_version: 1,
    suite: 'postgres',
    head: null,
    tree: null,
    status: 'failed',
    stage: 'identity',
    pass: null,
    fail: null,
    skip: null,
    bootstrap: false,
    teardown: false
  };
  let dir;
  try {
    Object.assign(receipt, identity());
    receipt.stage = 'isolation';
    if (
      process.argv.length !== 2 ||
      [
        'DATABASE_URL',
        'SILO_REGRESSION_DATABASE_URL',
        'MIGRATE_DB_URL',
        'DOCKER_HOST',
        'DOCKER_CONTEXT',
        'PGHOST',
        'PGSERVICE'
      ].some(key => process.env[key])
    )
      return receipt;
    dir = mkdtempSync(join(tmpdir(), 'silo-db-'));
    run('tar', ['-xf', '-'], dir, run('git', ['archive', receipt.head]));
    receipt.stage = 'install';
    run('bash', ['scripts/install-locked.sh'], dir);
    receipt.stage = 'database';
    const result = spawnSync('bash', ['scripts/run-regression-postgres.sh'], {
      cwd: dir,
      env,
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024
    });
    const markers = result.stdout?.split('\n') ?? [];
    receipt.bootstrap = markers.includes('silo:bootstrap-ok');
    receipt.teardown = markers.includes('silo:teardown-ok');
    const { complete, ...counts } = summarize(result.stderr ?? '');
    Object.assign(receipt, counts);
    if (!receipt.teardown) receipt.stage = 'teardown';
    if (result.status !== 0 || !complete || !receipt.bootstrap || !receipt.teardown) return receipt;
    receipt.stage = 'identity';
    const after = identity();
    if (after.head !== receipt.head || after.tree !== receipt.tree) return receipt;
    receipt.status = 'passed';
    receipt.stage = 'complete';
  } catch {
    // Never serialize child diagnostics, paths or connection strings.
  } finally {
    if (dir) {
      try {
        rmSync(dir, { recursive: true });
      } catch {
        receipt.status = 'failed';
        receipt.stage = 'teardown';
        receipt.teardown = false;
      }
    }
  }
  return receipt;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const receipt = verify();
  process.stdout.write(JSON.stringify(receipt) + '\n');
  process.exitCode = receipt.status === 'passed' ? 0 : 1;
}
