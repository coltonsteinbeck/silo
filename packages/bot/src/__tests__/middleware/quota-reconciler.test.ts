import { describe, expect, mock, spyOn, test } from 'bun:test';
import { QuotaReservationReconciler } from '../../middleware/quota-reconciler';

describe('QuotaReservationReconciler', () => {
  test('a stopped run no longer responds to its previous abort signal', () => {
    const reconciler = new QuotaReservationReconciler({
      reconcileQuotaUsageReservations: async () => ({
        processed: 0,
        committed: 0,
        released: 0,
        failed: 0
      }),
      getQuotaReservationBacklog: async () => ({
        reserved: 0,
        attempted: 0,
        staleAttempted: 0,
        oldestAttemptedSeconds: 0
      })
    });
    const original = new AbortController();
    const replacement = new AbortController();
    const stop = spyOn(reconciler, 'stop');
    try {
      reconciler.start(original.signal);
      reconciler.stop();
      reconciler.start(replacement.signal);
      original.abort();
      expect(stop).toHaveBeenCalledTimes(1);
      replacement.abort();
      expect(stop).toHaveBeenCalledTimes(2);
    } finally {
      reconciler.stop();
      stop.mockRestore();
    }
  });
  test.each([false, true])(
    'a restart queues one pass after the previous one, aborted %s',
    async aborted => {
      const gate = Promise.withResolvers<void>();
      const settled = { processed: 0, committed: 0, released: 0, failed: 0 };
      const reconcile = mock(async () => settled).mockImplementationOnce(async () => {
        await gate.promise;
        return settled;
      });
      const reconciler = new QuotaReservationReconciler({
        reconcileQuotaUsageReservations: reconcile,
        getQuotaReservationBacklog: async () => ({
          reserved: 0,
          attempted: 0,
          staleAttempted: 0,
          oldestAttemptedSeconds: 0
        })
      });
      const first = reconciler.runOnce();
      const controller = new AbortController();
      reconciler.start(controller.signal);
      expect(reconcile).toHaveBeenCalledTimes(1);
      if (aborted) controller.abort();
      gate.resolve();
      await first;
      expect(reconcile).toHaveBeenCalledTimes(aborted ? 1 : 2);
      reconciler.stop();
    }
  );
  test('runs a bounded batch and reads aggregate backlog only', async () => {
    const reconcileQuotaUsageReservations = mock(async () => ({
      processed: 1,
      committed: 1,
      released: 0,
      failed: 0
    }));
    const getQuotaReservationBacklog = mock(async () => ({
      reserved: 0,
      attempted: 0,
      staleAttempted: 0,
      oldestAttemptedSeconds: 0
    }));
    const reconciler = new QuotaReservationReconciler({
      reconcileQuotaUsageReservations,
      getQuotaReservationBacklog
    } as any);
    await reconciler.runOnce();
    expect(reconcileQuotaUsageReservations).toHaveBeenCalledWith(100, {
      guildId: undefined,
      after: undefined
    });
    expect(getQuotaReservationBacklog).toHaveBeenCalledTimes(1);
  });

  test('scopes forward and oldest scans and wraps its search after the last page', async () => {
    const cursor = { expiry: '2000-01-01 00:00:00.000123+00', key: 'fixture-key' };
    const empty = { processed: 0, committed: 0, released: 0, failed: 0 };
    const settle = mock(
      async (): Promise<typeof empty & { cursor?: typeof cursor }> => empty
    ).mockResolvedValueOnce({ ...empty, cursor });
    const backlog = mock(async () => ({
      reserved: 0,
      attempted: 0,
      staleAttempted: 0,
      oldestAttemptedSeconds: 0
    }));
    const reconciler = new QuotaReservationReconciler(
      {
        reconcileQuotaUsageReservations: settle,
        getQuotaReservationBacklog: backlog
      },
      'fixture-guild'
    );

    await reconciler.runOnce();
    await reconciler.runOnce();
    await reconciler.runOnce();

    expect(settle).toHaveBeenNthCalledWith(1, 100, { guildId: 'fixture-guild', after: undefined });
    expect(settle).toHaveBeenNthCalledWith(2, 90, { guildId: 'fixture-guild', after: cursor });
    expect(settle).toHaveBeenNthCalledWith(3, 10, { guildId: 'fixture-guild' });
    expect(settle).toHaveBeenNthCalledWith(4, 100, { guildId: 'fixture-guild', after: undefined });
    expect(backlog).toHaveBeenCalledTimes(3);
    expect(backlog).toHaveBeenCalledWith('fixture-guild');
  });

  test('does not overlap batches', async () => {
    let finish!: () => void;
    const pending = new Promise<void>(resolve => {
      finish = resolve;
    });
    const reconcileQuotaUsageReservations = mock(async () => {
      await pending;
      return { processed: 0, committed: 0, released: 0, failed: 0 };
    });
    const reconciler = new QuotaReservationReconciler({
      reconcileQuotaUsageReservations,
      getQuotaReservationBacklog: async () => ({
        reserved: 0,
        attempted: 0,
        staleAttempted: 0,
        oldestAttemptedSeconds: 0
      })
    } as any);
    const first = reconciler.runOnce();
    await reconciler.runOnce();
    expect(reconcileQuotaUsageReservations).toHaveBeenCalledTimes(1);
    finish();
    await first;
  });

  test('skips the backlog query when shutdown arrives during the retry page', async () => {
    const signal = new AbortController();
    const cursor = { expiry: '2000-01-01 00:00:00.000123+00', key: 'fixture-key' };
    const empty = { processed: 0, committed: 0, released: 0, failed: 0 };
    const reconcile = mock(async (): Promise<typeof empty & { cursor?: typeof cursor }> => empty)
      .mockResolvedValueOnce({ ...empty, cursor })
      .mockResolvedValueOnce(empty)
      .mockImplementationOnce(async () => {
        signal.abort();
        return empty;
      });
    const backlog = mock(async () => ({
      reserved: 0,
      attempted: 0,
      staleAttempted: 0,
      oldestAttemptedSeconds: 0
    }));
    const reconciler = new QuotaReservationReconciler({
      reconcileQuotaUsageReservations: reconcile,
      getQuotaReservationBacklog: backlog
    });
    await reconciler.runOnce(signal.signal);
    await reconciler.runOnce(signal.signal);
    expect(reconcile).toHaveBeenCalledTimes(3);
    expect(backlog).toHaveBeenCalledTimes(1);
  });

  test('retries the oldest reservations when the cursor page fails', async () => {
    const cursor = { expiry: '2000-01-01 00:00:00.000123+00', key: 'fixture-key' };
    const empty = { processed: 0, committed: 0, released: 0, failed: 0 };
    const settle = mock(async (): Promise<typeof empty & { cursor?: typeof cursor }> => empty)
      .mockResolvedValueOnce({ ...empty, cursor })
      .mockRejectedValueOnce(new Error('cursor scan timed out'))
      .mockResolvedValueOnce({ ...empty, processed: 1, released: 1 });
    const reconciler = new QuotaReservationReconciler(
      {
        reconcileQuotaUsageReservations: settle,
        getQuotaReservationBacklog: mock(async () => ({
          reserved: 0,
          attempted: 0,
          staleAttempted: 0,
          oldestAttemptedSeconds: 0
        }))
      },
      'fixture-guild'
    );
    await reconciler.runOnce();
    await reconciler.runOnce();
    expect(settle).toHaveBeenNthCalledWith(3, 10, { guildId: 'fixture-guild' });
    await reconciler.runOnce();
    expect(settle).toHaveBeenNthCalledWith(4, 90, { guildId: 'fixture-guild', after: cursor });
  });

  test('does not query more pages after a direct stop during the first query', async () => {
    const cursor = { expiry: '2000-01-01 00:00:00.000123+00', key: 'fixture-key' };
    const page = { processed: 0, committed: 0, released: 0, failed: 0, cursor };
    const settle = mock(async () => page);
    const backlog = mock(async () => ({
      reserved: 0,
      attempted: 0,
      staleAttempted: 0,
      oldestAttemptedSeconds: 0
    }));
    const reconciler = new QuotaReservationReconciler({
      reconcileQuotaUsageReservations: settle,
      getQuotaReservationBacklog: backlog
    });
    await reconciler.runOnce();
    settle.mockImplementationOnce(async () => {
      reconciler.stop();
      return page;
    });
    await reconciler.runOnce();
    expect(settle).toHaveBeenCalledTimes(2);
    expect(backlog).toHaveBeenCalledTimes(1);
  });

  test('continues to the backlog when the oldest page fails', async () => {
    const cursor = { expiry: '2000-01-01 00:00:00.000123+00', key: 'fixture-key' };
    const page = { processed: 1, committed: 0, released: 0, failed: 1, cursor };
    const settle = mock(async () => page)
      .mockResolvedValueOnce(page)
      .mockResolvedValueOnce(page)
      .mockRejectedValueOnce(new Error('retry page timed out'));
    const backlog = mock(async () => ({
      reserved: 0,
      attempted: 0,
      staleAttempted: 0,
      oldestAttemptedSeconds: 0
    }));
    const reconciler = new QuotaReservationReconciler({
      reconcileQuotaUsageReservations: settle,
      getQuotaReservationBacklog: backlog
    });
    await reconciler.runOnce();
    await reconciler.runOnce();
    expect(backlog).toHaveBeenCalledTimes(2);
    await reconciler.runOnce();
    expect(settle).toHaveBeenNthCalledWith(4, 90, { guildId: undefined, after: cursor });
  });
});
