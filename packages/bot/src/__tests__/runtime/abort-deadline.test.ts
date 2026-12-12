import { expect, test } from 'bun:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

const deadlineReplacement = /(?:\?\?|\|\|)\s*AbortSignal\.timeout\s*\(/g;

/** Lines where a caller signal replaces a deadline. Cancellation then has no timeout. */
export function deadlineReplacementLines(source: string): number[] {
  const lines: number[] = [];
  for (const match of source.matchAll(deadlineReplacement)) {
    lines.push(source.slice(0, match.index ?? 0).split('\n').length);
  }
  return lines;
}

function productionSources(root: string): string[] {
  const files: string[] = [];
  const visit = (directory: string) => {
    for (const entry of readdirSync(directory)) {
      if (
        entry === 'node_modules' ||
        entry === 'dist' ||
        entry === 'coverage' ||
        entry === '__tests__'
      )
        continue;
      const path = join(directory, entry);
      if (statSync(path).isDirectory()) {
        visit(path);
        continue;
      }
      if (entry.endsWith('.ts') && !entry.endsWith('.test.ts')) files.push(path);
    }
  };
  visit(root);
  return files;
}

test('production code composes a caller signal with AbortSignal.timeout', () => {
  const root = resolve(import.meta.dir, '../../../../..');
  const hits = productionSources(join(root, 'packages')).flatMap(file =>
    deadlineReplacementLines(readFileSync(file, 'utf8')).map(
      line => `${relative(root, file)}:${line}`
    )
  );
  if (hits.length > 0) {
    throw new Error(
      'Caller signal replaces AbortSignal.timeout, so cancellation drops the deadline and the request can hang. Compose them with AbortSignal.any([AbortSignal.timeout(ms), signal]) or combineAbortSignals.\n' +
        hits.join('\n')
    );
  }
  expect(hits).toEqual([]);
});

test('flags the deadline replacement fixed on xAI in ccb6225 and reintroduced for OpenAI image prep', () => {
  // 9126482 xAI requestJson and image fetch. 141fb26 reintroduced it on OpenAI image prep.
  const xaiBeforeFix = [
    'signal: init.signal || AbortSignal.timeout(30_000),',
    'signal: options?.signal || AbortSignal.timeout(180_000),'
  ].join('\n');
  const openaiReintroduction =
    'const prepareSignal = options?.signal ?? AbortSignal.timeout(180_000);';
  expect(deadlineReplacementLines(xaiBeforeFix)).toEqual([1, 2]);
  expect(deadlineReplacementLines(openaiReintroduction)).toEqual([1]);
  expect(
    deadlineReplacementLines('AbortSignal.any([AbortSignal.timeout(180_000), signal])')
  ).toEqual([]);
});
