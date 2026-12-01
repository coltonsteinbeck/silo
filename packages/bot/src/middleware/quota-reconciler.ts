import { logger } from '@silo/core';
import type { AdminAdapter, QuotaReconciliationCursor } from '../database/admin-adapter';

type QuotaReconciliationStore = Pick<
  AdminAdapter,
  'reconcileQuotaUsageReservations' | 'getQuotaReservationBacklog'
>;

/** Bounded, nonoverlapping recovery for expired reservation outcomes. */
export class QuotaReservationReconciler {
  private interval: ReturnType<typeof setInterval> | null = null;
  private running = false;
  private generation = 0;
  private pendingStart?: AbortSignal;
  private removeAbortListener?: () => void;

  private cursor?: QuotaReconciliationCursor;

  constructor(
    private readonly store: QuotaReconciliationStore,
    private readonly guildId?: string
  ) {}

  start(signal: AbortSignal): void {
    if (this.interval || signal.aborted) return;
    const onAbort = () => this.stop();
    signal.addEventListener('abort', onAbort, { once: true });
    this.removeAbortListener = () => signal.removeEventListener('abort', onAbort);
    this.interval = setInterval(() => void this.runOnce(signal), 15 * 60 * 1000);
    if (this.running) this.pendingStart = signal;
    else void this.runOnce(signal);
  }

  stop(): void {
    this.generation++;
    if (this.interval) clearInterval(this.interval);
    this.interval = null;
    this.pendingStart = undefined;
    this.removeAbortListener?.();
    this.removeAbortListener = undefined;
  }

  async runOnce(signal?: AbortSignal): Promise<void> {
    if (this.running || signal?.aborted) return;
    this.running = true;
    const generation = this.generation;
    const stopped = () => signal?.aborted || this.generation !== generation;
    try {
      const after = this.cursor;
      const page = await this.store
        .reconcileQuotaUsageReservations(after ? 90 : 100, {
          guildId: this.guildId,
          after
        })
        .catch(error => {
          this.logFailure(error);
          return undefined;
        });
      if (stopped() || (!page && !after)) return;
      const { cursor, ...settled } = page ?? {
        cursor: after,
        processed: 0,
        committed: 0,
        released: 0,
        failed: 0
      };
      this.cursor = cursor;
      if (after) {
        // Give rows skipped behind the cursor a bounded share of each batch.
        const retry = await this.store
          .reconcileQuotaUsageReservations(10, { guildId: this.guildId })
          .catch(error => {
            this.logFailure(error);
            return undefined;
          });
        if (retry) {
          settled.processed += retry.processed;
          settled.committed += retry.committed;
          settled.released += retry.released;
          settled.failed += retry.failed;
        }
      }
      if (stopped()) return;
      const backlog = await this.store.getQuotaReservationBacklog(this.guildId);
      if (stopped()) return;
      const summary = {
        event: 'quota_reservation_reconciliation',
        ...settled,
        ...backlog
      };
      if (settled.failed > 0 || backlog.staleAttempted > 0) {
        logger.error('Quota reservation settlement needs review', summary);
      } else if (settled.processed > 0 || backlog.attempted > 0) {
        logger.info('Quota reservation settlement', summary);
      }
    } catch (error) {
      this.logFailure(error);
    } finally {
      this.running = false;
      const pending = this.pendingStart;
      this.pendingStart = undefined;
      if (pending) void this.runOnce(pending);
    }
  }

  private logFailure(error: unknown): void {
    logger.error('Quota reservation reconciliation failed', {
      event: 'quota_reservation_reconciliation_failed',
      errorType: error instanceof Error ? error.name : 'unknown'
    });
  }
}
