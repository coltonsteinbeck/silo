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
    expect(reconcileQuotaUsageReservations).toHaveBeenCalledWith(100);
    expect(getQuotaReservationBacklog).toHaveBeenCalledTimes(1);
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
});
