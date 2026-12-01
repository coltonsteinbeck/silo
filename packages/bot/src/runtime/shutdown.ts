import { performance } from 'node:perf_hooks';
import type { Client } from 'discord.js';
import type { logger as coreLogger } from '@silo/core';
import type { PostgresAdapter } from '../database/postgres';
import type { HealthServer } from '../health/server';
import type { ReleaseProcessLock } from './process-lock';
import { awaitTracingShutdown } from './tracing-shutdown';

type Logger = Pick<typeof coreLogger, 'debug' | 'info' | 'warn' | 'error'>;

let shutdownInProgress = false;

export async function shutdownApplication({
  signal,
  client,
  db,
  healthServer,
  releaseProcessLock,
  releaseRuntimeLease,
  shutdownTracing,
  stopRadio,
  drainQuota,
  log,
  exit = process.exit,
  tracingShutdownTimeoutMs = 1000,
  quotaShutdownTimeoutMs = 5_000
}: {
  signal: 'SIGTERM' | 'SIGINT' | 'guild scope change';
  client: Client;
  db: PostgresAdapter;
  healthServer: HealthServer;
  releaseProcessLock: ReleaseProcessLock | null;
  releaseRuntimeLease?: () => Promise<void>;
  shutdownTracing: () => Promise<void>;
  stopRadio?: () => Promise<void>;
  drainQuota?: (signal: AbortSignal, deadlineMs: number) => Promise<void>;
  log: Logger;
  exit?: (code?: number) => never;
  tracingShutdownTimeoutMs?: number;
  quotaShutdownTimeoutMs?: number;
}): Promise<void> {
  if (shutdownInProgress) {
    return;
  }

  shutdownInProgress = true;
  log.info(`Received ${signal}, shutting down application`);

  try {
    const tracingShutdownOutcome = await awaitTracingShutdown({
      shutdownTracing,
      timeoutMs: tracingShutdownTimeoutMs
    });
    if (tracingShutdownOutcome === 'timed_out') {
      log.warn('Tracing shutdown timed out during application shutdown', {
        tracingShutdownTimeoutMs
      });
    }
  } catch (error) {
    log.warn('Failed to flush Langfuse traces during shutdown', error);
  }

  try {
    await healthServer.stop();
  } catch (error) {
    log.error('Failed to stop health server:', error);
  }

  try {
    await stopRadio?.();
  } catch (error) {
    log.error('Failed to stop radio playback during shutdown:', error);
  }

  const quotaDeadlineMs = performance.now() + quotaShutdownTimeoutMs;
  const quotaDeadline = AbortSignal.timeout(quotaShutdownTimeoutMs);
  const quotaTimedOut = new Promise<void>(resolve =>
    quotaDeadline.addEventListener('abort', () => resolve(), { once: true })
  );
  try {
    if (drainQuota) await Promise.race([drainQuota(quotaDeadline, quotaDeadlineMs), quotaTimedOut]);
  } catch (error) {
    log.error('Failed to drain quota during shutdown:', error);
  }

  const alertDeadline = AbortSignal.timeout(1_000);
  const alert = Promise.race([
    healthServer.notifyShutdown(alertDeadline),
    new Promise<void>(resolve =>
      alertDeadline.addEventListener('abort', () => resolve(), { once: true })
    )
  ]).catch(error => log.warn('Shutdown health notification failed', error));

  await alert;
  try {
    await client.destroy();
  } catch (error) {
    log.error('Failed to destroy Discord client:', error);
  }

  try {
    // pool.end() stops new work but waits for checked-out clients. It cannot
    // extend the quota deadline. Unconfirmed outcomes remain in the journals.
    await Promise.race([db.disconnect(), quotaTimedOut]);
    if (quotaDeadline.aborted) log.warn('Quota drain or database close timed out during shutdown');
  } catch (error) {
    log.error('Failed to disconnect database:', error);
  }

  try {
    await releaseRuntimeLease?.();
  } catch (error) {
    log.warn('Failed to release runtime leader lease during shutdown', error);
  }

  try {
    releaseProcessLock?.();
  } catch (error) {
    log.warn('Failed to release process lock during shutdown', error);
  }

  exit(signal === 'guild scope change' ? 1 : 0);
}

export function resetShutdownStateForTests(): void {
  shutdownInProgress = false;
}
