import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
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

// Pinned Bun release manifest: sorted suite paths (including ':') plus case titles.
const expected = 89;
const manifest = '5db8f7c4d83566e3482c1590ae6ebe394ec44f4ce45cd830c666e3d6424e14e8';

export function summarize(log) {
  const rows = [];
  const suites = new Set();
  const totals = new Map();
  let suite, summary;
  let consistent = true;
  for (const line of log.split('\n')) {
    if (line.endsWith('.test.ts:')) {
      if (suites.has(line) || totals.size || summary) consistent = false;
      suite = line;
      suites.add(line);
    } else if (line.startsWith('(pass) ')) {
      if (!suite || totals.size || summary) consistent = false;
      rows.push(suite + line.slice(7).replace(/ \[[\d.]+ms\]$/, ''));
    } else if (/^\((fail|skip|todo)\)/.test(line)) {
      consistent = false;
    } else if (/^\s*\d+ (pass|fail|skip|todo)\b/.test(line)) {
      const match = line.match(/^\s*(\d+) (pass|fail|skip)$/);
      if (!match || totals.has(match[2]) || summary) consistent = false;
      else totals.set(match[2], Number(match[1]));
    } else if (line.startsWith('Ran ')) {
      if (summary) consistent = false;
      summary = line.match(/^Ran (\d+) tests across 4 files\.(?: \[[\d.]+s\])?$/);
      if (!summary) consistent = false;
    }
  }
  const pass = totals.get('pass') ?? null;
  const fail = totals.get('fail') ?? null;
  const skip = totals.get('skip') ?? (summary ? 0 : null);
  const complete =
    consistent &&
    pass === expected &&
    fail === 0 &&
    skip === 0 &&
    Number(summary?.[1]) === expected &&
    suites.size === 4 &&
    rows.length === expected &&
    createHash('sha256').update(JSON.stringify(rows.sort())).digest('hex') === manifest;
  return { pass, fail, skip, complete };
}

export function validReceipt(input, { head, tree }) {
  return (
    input ===
    JSON.stringify({
      schema_version: 1,
      suite: 'postgres',
      head,
      tree,
      status: 'passed',
      stage: 'complete',
      pass: expected,
      fail: 0,
      skip: 0,
      bootstrap: true,
      teardown: true
    })
  );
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
    const markers = result.stdout?.split('\n').filter(line => line.startsWith('silo:')) ?? [];
    receipt.bootstrap = markers[0] === 'silo:bootstrap-ok';
    receipt.teardown = markers.length === 2 && markers[1] === 'silo:teardown-ok';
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
  if (process.argv[2] === '--check') {
    try {
      const pin = identity();
      const input = readFileSync(0, 'utf8');
      if (pin.head === process.argv[3] && validReceipt(input, pin)) process.exit(0);
    } catch {
      // Missing identity or unreadable input cannot qualify a release.
    }
    process.exit(1);
  }
  const receipt = verify();
  process.stdout.write(JSON.stringify(receipt) + '\n');
  process.exitCode = receipt.status === 'passed' ? 0 : 1;
}
