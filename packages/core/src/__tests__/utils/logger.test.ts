import { afterEach, expect, spyOn, test } from 'bun:test';
import { logger } from '../../utils/logger';

const levels = ['debug', 'info', 'warn', 'error'] as const;

afterEach(() => logger.setLevel('info'));

test.each([...levels])('filters and formats messages at level %s', minimum => {
  logger.setLevel(minimum);
  const details = { count: 2 };
  for (const level of levels) {
    const output = spyOn(console, level).mockImplementation(() => {});
    try {
      logger[level]('sample', details, 42);
      if (levels.indexOf(level) < levels.indexOf(minimum)) {
        expect(output).not.toHaveBeenCalled();
      } else {
        expect(output).toHaveBeenCalledTimes(1);
        expect(output).toHaveBeenCalledWith(`[${level.toUpperCase()}] sample`, details, 42);
      }
    } finally {
      output.mockRestore();
    }
  }
});
