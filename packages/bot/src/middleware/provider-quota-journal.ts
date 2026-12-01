import { performance } from 'node:perf_hooks';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { logger } from '@silo/core';
import type { AdminAdapter } from '../database/admin-adapter';
import {
  isRetryableQuotaJournalError,
  openLocalQuotaJournal,
  retryQuotaJournalWrites,
  type ScopedQuotaJournalReplay
} from '../database/local-quota-journal';
import type { ImageModelRejectionEvidence } from '../providers/image-rejection';

const REPLAY_INTERVAL_MS = 60_000;
const REPLAY_BATCH_SIZE = 25;
const AUTHORIZED_GRACE_MS = 2 * 60 * 60 * 1000;
const MAX_OUTSTANDING_OUTCOMES = 256;

export type TerminalQuotaOutcome =
  | {
      kind: 'rejected';
      key: string;
      guild: string;
      user: string;
      status: 400 | 404;
      request_id: string;
    }
  | { kind: 'actual'; key: string; actual_amount: number }
  | { kind: 'unstarted'; key: string };

const deleteOutcome = {
  rejected: 'DELETE FROM rejections WHERE key = ?',
  actual: 'DELETE FROM measurements WHERE key = ?',
  unstarted: 'DELETE FROM starts WHERE key = ?'
};
const retryOutcome = {
  rejected: 'UPDATE rejections SET retry_at = ? WHERE key = ?',
  actual: 'UPDATE measurements SET retry_at = ? WHERE key = ?',
  unstarted: 'UPDATE starts SET retry_at = ? WHERE key = ?'
};

export class ProviderQuotaJournal {
  private path?: string;
  private replaying?: Promise<void>;
  private readonly settlingDeferred = new Set<string>();
  private closing = false;
  private onIdle?: () => void;
  private readonly starting = new Set<string>();
  private readonly inFlight = new Set<string>();
  private readonly deferred = new Map<string, TerminalQuotaOutcome>();

  constructor(
    private readonly store: Pick<
      AdminAdapter,
      | 'releaseRejectedImageQuotaUsage'
      | 'recordQuotaUsageActual'
      | 'commitQuotaUsage'
      | 'recoverUnstartedProviderQuota'
      | 'settleAuthorizedProviderQuota'
    >,
    private readonly applicationId: string,
    private readonly databaseId: () => Promise<string>,
    private readonly directory = process.env.SILO_VOICE_QUOTA_DIRECTORY ??
      join(homedir(), '.local', 'state', 'silo', 'voice-quota'),
    private readonly replayScope?: ScopedQuotaJournalReplay
  ) {}

  private async resolvePath(): Promise<string> {
    if (!this.path) {
      const namespace = createHash('sha256')
        .update(JSON.stringify([this.applicationId, await this.databaseId()]))
        .digest('hex');
      // Keep the existing file name so pending rejections are replayed after upgrade.
      this.path = join(this.directory, `image-rejections-${namespace}.sqlite`);
    }
    return this.path;
  }

  async prepare(): Promise<void> {
    const db = this.open(await this.resolvePath());
    db.close();
  }

  private open(path: string, waitForWriter?: boolean) {
    const db = openLocalQuotaJournal(path, waitForWriter);
    try {
      db.exec(`
        CREATE TABLE IF NOT EXISTS rejections (
          key TEXT PRIMARY KEY, guild TEXT NOT NULL, user TEXT NOT NULL,
          status INTEGER NOT NULL, request_id TEXT NOT NULL, retry_at INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS measurements (
          key TEXT PRIMARY KEY, actual_amount INTEGER NOT NULL CHECK (actual_amount BETWEEN 1 AND 2147483647),
          retry_at INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS starts (
          key TEXT PRIMARY KEY, retry_at INTEGER NOT NULL DEFAULT 0,
          recovering INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS authorized_starts (
          key TEXT PRIMARY KEY, authorized_at INTEGER NOT NULL, retry_at INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS unresolved_authorized_starts (
          key TEXT PRIMARY KEY, authorized_at INTEGER NOT NULL, reason TEXT NOT NULL
        );
      `);
      db.transaction(() => {
        if (
          !db
            .query<{ name: string }, []>('PRAGMA table_info(authorized_starts)')
            .all()
            .some(column => column.name === 'retry_at')
        ) {
          db.exec('ALTER TABLE authorized_starts ADD COLUMN retry_at INTEGER NOT NULL DEFAULT 0');
        }
      }).immediate();
      return db;
    } catch (error) {
      db.close();
      throw error;
    }
  }

  beginStart(key: string): void {
    if (this.closing) throw new Error('Provider quota journal is closing');
    if (this.inFlight.size + this.deferred.size >= MAX_OUTSTANDING_OUTCOMES) {
      throw new Error('Provider quota settlement queue is full');
    }
    if (!this.path) throw new Error('Provider quota journal was not prepared');
    const db = openLocalQuotaJournal(this.path);
    try {
      db.run('INSERT INTO starts (key) VALUES (?)', [key]);
      this.starting.add(key);
      this.inFlight.add(key);
    } finally {
      db.close();
    }
  }

  authorizeStart(key: string): void {
    if (this.closing) throw new Error('Provider quota journal is closing');
    if (!this.path || !this.starting.has(key)) throw new Error('Provider quota start is missing');
    const db = openLocalQuotaJournal(this.path);
    try {
      db.transaction(() => {
        if (db.run('DELETE FROM starts WHERE key = ? AND recovering = 0', [key]).changes !== 1) {
          throw new Error('Provider quota start is missing');
        }
        // A crash at dispatch cannot prove that the provider call was never sent.
        db.run('INSERT INTO authorized_starts (key, authorized_at) VALUES (?, ?)', [
          key,
          Date.now()
        ]);
      })();
      this.starting.delete(key);
    } finally {
      db.close();
    }
  }

  cancelStart(key: string): void {
    this.starting.delete(key);
    this.record({ kind: 'unstarted', key }, false);
  }

  finish(key: string): void {
    this.inFlight.delete(key);
    if (this.inFlight.size === 0) this.onIdle?.();
  }

  recordRejected(
    key: string,
    guild: string,
    user: string,
    evidence: ImageModelRejectionEvidence
  ): void {
    this.record({
      kind: 'rejected',
      key,
      guild,
      user,
      status: evidence.status,
      request_id: evidence.requestId
    });
  }

  recordActual(key: string, actualAmount: number): void {
    this.record({ kind: 'actual', key, actual_amount: actualAmount });
  }

  private record(row: TerminalQuotaOutcome, waitForWriter = !this.closing): void {
    try {
      this.persist(row, waitForWriter);
    } catch (error) {
      // Admission reserves room for each in-flight call's terminal outcome.
      if (this.inFlight.has(row.key) || this.deferred.size < MAX_OUTSTANDING_OUTCOMES) {
        this.deferred.set(row.key, row);
      }
      throw error;
    }
  }

  private persist(row: TerminalQuotaOutcome, waitForWriter?: boolean): void {
    if (!this.path) throw new Error('Provider quota journal was not prepared');
    const db = openLocalQuotaJournal(this.path, waitForWriter);
    try {
      db.transaction(() => {
        if (row.kind === 'actual') {
          db.run(
            'INSERT INTO measurements (key, actual_amount) VALUES (?, ?) ON CONFLICT (key) DO NOTHING',
            [row.key, row.actual_amount]
          );
        } else if (row.kind === 'rejected') {
          db.run(
            `INSERT INTO rejections (key, guild, user, status, request_id) VALUES (?, ?, ?, ?, ?)
             ON CONFLICT (key) DO NOTHING`,
            [row.key, row.guild, row.user, row.status, row.request_id]
          );
        } else {
          db.run('INSERT INTO starts (key) VALUES (?) ON CONFLICT (key) DO NOTHING', [row.key]);
        }
        db.run('DELETE FROM authorized_starts WHERE key = ?', [row.key]);
        db.run('DELETE FROM unresolved_authorized_starts WHERE key = ?', [row.key]);
      })();
    } finally {
      db.close();
    }
  }

  acknowledge(key: string, outcome: TerminalQuotaOutcome['kind'], waitForWriter = true): void {
    if (this.deferred.get(key)?.kind === outcome) this.deferred.delete(key);
    if (!this.path || !existsSync(this.path)) return;
    const db = openLocalQuotaJournal(this.path, waitForWriter && !this.closing);
    try {
      db.transaction(() => {
        db.run(deleteOutcome[outcome], [key]);
        db.run('DELETE FROM authorized_starts WHERE key = ?', [key]);
        db.run('DELETE FROM unresolved_authorized_starts WHERE key = ?', [key]);
      })();
    } finally {
      db.close();
    }
  }

  start(signal: AbortSignal): void {
    if (signal.aborted) return;
    void this.flush();
    const timer = setInterval(() => void this.flush(), REPLAY_INTERVAL_MS);
    timer.unref();
    signal.addEventListener('abort', () => clearInterval(timer), { once: true });
  }

  flush(now = Date.now()): Promise<void> {
    if (this.replaying) return this.replaying;
    if (this.closing) return Promise.resolve();
    return (this.replaying = this.replay(now).finally(() => {
      this.replaying = undefined;
    }));
  }

  async drainOnShutdown(signal: AbortSignal): Promise<void> {
    this.closing = true;
    if (signal.aborted) return;
    const retryDisk = () => this.persistDeferredToDisk();
    retryDisk();
    const timer = setInterval(retryDisk, 100);
    timer.unref();
    const idle = Promise.withResolvers<void>();
    this.onIdle = () => idle.resolve();
    if (this.inFlight.size === 0) idle.resolve();
    const stopRetry = () => {
      clearInterval(timer);
      retryDisk();
      idle.resolve();
    };
    signal.addEventListener('abort', stopRetry, { once: true });
    try {
      await this.flushDeferred(() => signal.aborted, true);
      await this.replaying;
      await idle.promise;
      retryDisk();
      if (!signal.aborted) await this.replay(Date.now(), signal);
    } finally {
      this.onIdle = undefined;
      signal.removeEventListener('abort', stopRetry);
      clearInterval(timer);
    }
  }

  finishOnLeaseLoss(): TerminalQuotaOutcome[] {
    this.closing = true;
    this.persistDeferredToDisk();
    return [...this.deferred.values()];
  }

  retryDeferredPersistenceOnLeaseLoss(deadline: number): void {
    retryQuotaJournalWrites(deadline, () => this.persistDeferredToDisk(deadline));
  }

  private persistDeferredToDisk(deadline = performance.now() + 20): boolean {
    // Disk recovery is independent of PostgreSQL ownership. Rotate failures
    // across sweeps so later outcomes also get a chance to reach the journal.
    let retry = false;
    for (const [key, row] of [...this.deferred]) {
      if (performance.now() >= deadline) break;
      try {
        this.persist(row, false);
        this.deferred.delete(key);
      } catch (error) {
        retry ||= isRetryableQuotaJournalError(error);
        this.deferred.delete(key);
        this.deferred.set(key, row);
      }
    }
    return retry;
  }

  private async replay(now: number, closingSignal?: AbortSignal): Promise<void> {
    const stopped = () => (closingSignal ? closingSignal.aborted : this.closing);
    try {
      const path = await this.resolvePath();
      await this.flushDeferred(stopped, Boolean(closingSignal));
      if (stopped()) return;
      if (!existsSync(path)) {
        if (closingSignal) logger.info('No provider quota journal requires replay');
        return;
      }
      const db = this.open(path, !closingSignal);
      try {
        const due = closingSignal ? Number.MAX_SAFE_INTEGER : now;
        const inFlight = JSON.stringify([...this.starting]);
        const pendingRows = db.query<
          TerminalQuotaOutcome,
          [number, string, number, string | null, number]
        >(
          `WITH candidates AS (SELECT 'rejected' AS kind, key, guild, user, status, request_id,
                    NULL AS actual_amount, retry_at, rowid AS entry_order
               FROM rejections WHERE retry_at <= ?1
             UNION ALL
             SELECT 'actual' AS kind, key, NULL, NULL, NULL, NULL, actual_amount, retry_at, rowid
               FROM measurements WHERE retry_at <= ?1
             UNION ALL
             SELECT 'unstarted' AS kind, key, NULL, NULL, NULL, NULL, NULL, retry_at, rowid
               FROM starts WHERE retry_at <= ?1 AND ?3 = 0
                 AND key NOT IN (SELECT value FROM json_each(?2)))
             SELECT * FROM candidates WHERE (?4 IS NULL OR key > ?4)
             ORDER BY ${this.replayScope ? 'key, kind' : 'retry_at, entry_order, kind'} LIMIT ?5`
        );
        const load = (cursor: string | null, limit: number) =>
          pendingRows.all(due, inFlight, closingSignal ? 1 : 0, cursor, limit);
        const source = closingSignal ? 'provider-shutdown-outcomes' : 'provider-outcomes';
        do {
          const pending = this.replayScope
            ? await this.replayScope.page(source, load, row => row.key, REPLAY_BATCH_SIZE)
            : load(null, REPLAY_BATCH_SIZE);
          for (const row of pending) {
            if (stopped()) return;
            try {
              // Claim the start before awaiting the database so a replaced worker cannot dispatch it.
              if (
                row.kind === 'unstarted' &&
                db.run('UPDATE starts SET recovering = 1 WHERE key = ?', [row.key]).changes !== 1
              ) {
                continue;
              }
              await this.settle(row);
              db.run(deleteOutcome[row.kind], [row.key]);
            } catch {
              if (stopped()) return;
              try {
                db.run(retryOutcome[row.kind], [Date.now() + REPLAY_INTERVAL_MS, row.key]);
              } catch (error) {
                logger.warn('Provider quota retry time could not be updated', {
                  outcome: row.kind,
                  errorType: error instanceof Error ? error.name : 'unknown'
                });
              }
              logger.warn(
                row.kind === 'unstarted'
                  ? 'Provider start remains queued until reservation recovery can be confirmed'
                  : 'Provider quota outcome remains queued for settlement',
                { outcome: row.kind }
              );
            }
          }
        } while (closingSignal && !stopped() && this.replayScope?.hasMore(source));
        if (closingSignal) {
          const remaining =
            db
              .query<{ count: number }, []>(
                'SELECT (SELECT COUNT(*) FROM rejections) + (SELECT COUNT(*) FROM measurements) AS count'
              )
              .get()?.count ?? 0;
          if (remaining || this.deferred.size)
            logger.warn('Confirmed provider quota requires compatible replay', {
              pending: remaining + this.deferred.size
            });
          else logger.info('Confirmed provider quota drain completed');
        } else {
          await this.replayAuthorized(db, now, stopped);
        }
      } finally {
        db.close();
      }
    } catch {
      logger.warn('Provider quota journal could not replay');
    }
  }

  private async replayAuthorized(
    db: ReturnType<typeof openLocalQuotaJournal>,
    now: number,
    stopped: () => boolean
  ): Promise<void> {
    const protectedKeys = JSON.stringify([...this.inFlight, ...this.deferred.keys()]);
    const authorizedRows = db.query<
      { key: string; authorized_at: number },
      [number, number, string, string | null, number]
    >(
      `SELECT key, authorized_at FROM authorized_starts
        WHERE authorized_at <= ?1 AND retry_at <= ?2
          AND key NOT IN (SELECT value FROM json_each(?3))
          AND (?4 IS NULL OR key > ?4)
        ORDER BY ${this.replayScope ? 'key' : 'retry_at, authorized_at'} LIMIT ?5`
    );
    const load = (cursor: string | null, limit: number) =>
      authorizedRows.all(now - AUTHORIZED_GRACE_MS, now, protectedKeys, cursor, limit);
    const authorized = this.replayScope
      ? await this.replayScope.page(
          'provider-authorizations',
          load,
          row => row.key,
          REPLAY_BATCH_SIZE
        )
      : load(null, REPLAY_BATCH_SIZE);
    for (const { key, authorized_at } of authorized) {
      if (stopped()) return;
      if (!db.query('SELECT 1 FROM authorized_starts WHERE key = ?').get(key)) continue;
      try {
        const result = await this.store.settleAuthorizedProviderQuota(key);
        if (result !== 'pending') {
          db.transaction(() => {
            if (db.run('DELETE FROM authorized_starts WHERE key = ?', [key]).changes !== 1) return;
            if (result !== 'settled') {
              db.run(
                `INSERT INTO unresolved_authorized_starts (key, authorized_at, reason)
                VALUES (?, ?, ?) ON CONFLICT (key) DO NOTHING`,
                [key, authorized_at, result]
              );
            }
          })();
          continue;
        }
      } catch {
        logger.warn('Authorized provider quota remains queued for settlement');
      }
      if (stopped()) return;
      try {
        db.run('UPDATE authorized_starts SET retry_at = ? WHERE key = ?', [
          now + REPLAY_INTERVAL_MS,
          key
        ]);
      } catch (error) {
        logger.warn('Authorized quota retry time could not be updated', {
          errorType: error instanceof Error ? error.name : 'unknown'
        });
      }
    }
  }

  private async flushDeferred(stopped: () => boolean, drain: boolean): Promise<void> {
    let progress: boolean;
    do {
      const batch = [...this.deferred.entries()].filter(([key]) => !this.settlingDeferred.has(key));
      const limit = drain ? batch.length : Math.min(batch.length, REPLAY_BATCH_SIZE);
      let next = 0;
      progress = false;
      const worker = async () => {
        while (!stopped() && next < limit) {
          const [key, row] = batch[next++]!;
          if (this.deferred.get(key) !== row || this.settlingDeferred.has(key)) continue;
          this.settlingDeferred.add(key);
          try {
            try {
              this.persist(row, !drain);
            } catch {
              await this.settle(row);
              this.acknowledge(key, row.kind, !drain);
            }
            if (this.deferred.get(key) === row) this.deferred.delete(key);
          } catch {
            if (this.deferred.get(key) === row) {
              this.deferred.delete(key);
              this.deferred.set(key, row);
            }
          } finally {
            this.settlingDeferred.delete(key);
            if (this.deferred.get(key) !== row) progress = true;
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(drain ? 4 : 1, limit) }, worker));
    } while (drain && progress && this.deferred.size && !stopped());
  }

  private async settle(row: TerminalQuotaOutcome): Promise<void> {
    if (row.kind === 'unstarted') {
      if (!(await this.store.recoverUnstartedProviderQuota(row.key))) {
        throw new Error('Unconfirmed recovery of an unstarted provider reservation');
      }
      return;
    }
    if (row.kind === 'rejected') {
      const result = await this.store.releaseRejectedImageQuotaUsage(row.key, row.guild, row.user, {
        status: row.status,
        code: 'model_not_found',
        requestId: row.request_id
      });
      if (result.status !== 'released') throw new Error('Unconfirmed image quota release');
      return;
    }
    await this.store.recordQuotaUsageActual(row.key, row.actual_amount);
    const result = await this.store.commitQuotaUsage(row.key, row.actual_amount);
    if (result.status !== 'committed' || result.actualAmount !== row.actual_amount) {
      throw new Error('Unconfirmed image quota commit');
    }
  }
}
