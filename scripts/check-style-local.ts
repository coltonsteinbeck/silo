import { readFileSync } from 'node:fs';

// The tools check file contents, but a plugin update or a changed TypeScript
// project can also invalidate results for untouched files.
const inputs = [
  'bun.lock',
  'package.json',
  'eslint.config.js',
  'tsconfig.json',
  '.prettierrc.json',
  '.prettierignore',
  '.gitignore',
  ...Array.from(new Bun.Glob('packages/*/{package,tsconfig}.json').scanSync()).sort()
];
const digest = new Bun.CryptoHasher('sha256');
for (const path of inputs) {
  digest.update(path).update('\0').update(readFileSync(path)).update('\0');
}
const cache = 'node_modules/.cache/silo-style/' + digest.digest('hex');

function check(script: string, tool: string) {
  return Bun.spawn(
    [
      'bun',
      'run',
      script,
      '--cache',
      '--cache-strategy',
      'content',
      '--cache-location',
      `${cache}/${tool}`
    ],
    { stdout: 'inherit', stderr: 'inherit' }
  ).exited;
}

const results = await Promise.all([check('lint', 'eslint'), check('format:check', 'prettier')]);
if (results.some(code => code !== 0)) process.exitCode = 1;
