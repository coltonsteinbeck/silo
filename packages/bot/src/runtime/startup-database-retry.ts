import { setTimeout as sleep } from 'node:timers/promises';

const TRANSIENT_STARTUP_CODES = new Set([
  'EAI_AGAIN',
  'ENOTFOUND',
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'EHOSTUNREACH',
  'ENETUNREACH',
  '08001',
  '08006',
  '57P01',
  '57P02',
  '57P03'
]);

const connectionErrors = new Map([
  ['timeout expired', 'ETIMEDOUT'],
  ['Connection terminated unexpectedly', 'ECONNRESET']
]);

export async function retryDatabaseStartup<T>(
  attempt: () => Promise<T>,
  onRetry: (reason: string, delayMs: number) => void,
  wait: (delayMs: number) => Promise<unknown> = sleep
): Promise<T> {
  let delayMs = 1000;
  // The supervisor's stop signal can terminate the process before Discord is connected.
  for (;;) {
    try {
      return await attempt();
    } catch (error) {
      const code = error instanceof Error && 'code' in error ? String(error.code) : '';
      const reason =
        code || (error instanceof Error ? connectionErrors.get(error.message) : undefined);
      if (!reason || !TRANSIENT_STARTUP_CODES.has(reason)) throw error;
      onRetry(reason, delayMs);
      await wait(delayMs);
      delayMs = Math.min(delayMs * 2, 30_000);
    }
  }
}
