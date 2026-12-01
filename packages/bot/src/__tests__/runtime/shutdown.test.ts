import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { resetShutdownStateForTests, shutdownApplication } from '../../runtime/shutdown';

function createLogger() {
  return {
    debug: mock(() => {}),
    info: mock(() => {}),
    warn: mock(() => {}),
    error: mock(() => {})
  };
}

describe('shutdownApplication', () => {
  beforeEach(() => {
    resetShutdownStateForTests();
  });

  test('flushes tracing and closes runtime resources once', async () => {
    const shutdownTracing = mock(async () => {});
    const stop = mock(async () => {});
    const destroy = mock(() => {});
    const disconnect = mock(async () => {});
    const releaseProcessLock = mock(() => {});
    const releaseRuntimeLease = mock(async () => {
      expect(destroy).toHaveBeenCalledTimes(1);
      expect(disconnect).toHaveBeenCalledTimes(1);
    });
    const stopRadio = mock(async () => {});
    const exit = mock((() => undefined) as (code?: number) => never);
    const drainQuota = mock(async (signal: AbortSignal) => {
      expect(signal.aborted).toBe(false);
      expect(destroy).not.toHaveBeenCalled();
      expect(disconnect).not.toHaveBeenCalled();
    });

    await shutdownApplication({
      signal: 'SIGTERM',
      client: { destroy } as never,
      db: { disconnect } as never,
      healthServer: { stop, notifyShutdown: async () => {} } as never,
      releaseProcessLock,
      releaseRuntimeLease,
      shutdownTracing,
      drainQuota,
      stopRadio,
      log: createLogger(),
      exit
    });

    expect(shutdownTracing).toHaveBeenCalledTimes(1);
    expect(stop).toHaveBeenCalledTimes(1);
    expect(stopRadio).toHaveBeenCalledTimes(1);
    expect(drainQuota).toHaveBeenCalledTimes(1);
    expect(destroy).toHaveBeenCalledTimes(1);
    expect(disconnect).toHaveBeenCalledTimes(1);
    expect(releaseProcessLock).toHaveBeenCalledTimes(1);
    expect(releaseRuntimeLease).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(0);
  });

  test('exits at the quota deadline even if the pool still has a settlement client', async () => {
    const log = createLogger();
    const settled = Promise.withResolvers<void>();
    const closed = Promise.withResolvers<void>();
    const drainQuota = mock(() => settled.promise);
    const disconnect = mock(() => closed.promise);
    const releaseRuntimeLease = mock(async () => {});
    const exit = mock((() => undefined) as (code?: number) => never);

    await shutdownApplication({
      signal: 'SIGTERM',
      client: { destroy: async () => {} } as never,
      db: { disconnect } as never,
      healthServer: { stop: async () => {}, notifyShutdown: async () => {} } as never,
      releaseProcessLock: null,
      releaseRuntimeLease,
      shutdownTracing: async () => {},
      drainQuota,
      quotaShutdownTimeoutMs: 10,
      log,
      exit
    });

    expect(drainQuota).toHaveBeenCalledTimes(1);
    expect(disconnect).toHaveBeenCalledTimes(1);
    expect(releaseRuntimeLease).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(0);
    expect(log.warn).toHaveBeenCalledWith(
      'Quota drain or database close timed out during shutdown'
    );
    settled.resolve();
    closed.resolve();
  });

  test('settles quota before the shutdown notification reads from the database', async () => {
    const destroy = mock(() => {});
    const notifyShutdown = mock(async () => {
      expect(drainQuota).toHaveBeenCalledTimes(1);
      expect(destroy).not.toHaveBeenCalled();
    });
    const drainQuota = mock(async () => {
      expect(notifyShutdown).not.toHaveBeenCalled();
      expect(destroy).not.toHaveBeenCalled();
    });
    await shutdownApplication({
      signal: 'SIGTERM',
      client: { destroy } as never,
      db: { disconnect: async () => {} } as never,
      healthServer: { stop: async () => {}, notifyShutdown } as never,
      releaseProcessLock: null,
      shutdownTracing: async () => {},
      drainQuota,
      log: createLogger(),
      exit: (() => undefined) as never
    });
    expect(drainQuota).toHaveBeenCalledTimes(1);
    expect(destroy).toHaveBeenCalledTimes(1);
  });
});
