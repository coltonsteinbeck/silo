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
