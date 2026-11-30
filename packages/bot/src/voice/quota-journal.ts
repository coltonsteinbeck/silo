import type { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { performance } from 'node:perf_hooks';
import { join } from 'node:path';
import { logger } from '@silo/core';
import type { ClientConfig } from 'pg';
import type { AdminAdapter } from '../database/admin-adapter';
import {
  isRetryableQuotaJournalError,
  openLocalQuotaJournal,
  retryQuotaJournalWrites,
  type ScopedQuotaJournalReplay
} from '../database/local-quota-journal';
import type { TerminalQuotaOutcome } from '../middleware/provider-quota-journal';

const RETRY_INTERVAL_MS = 60_000;
const COMMIT_TIMEOUT_MS = 5_000;
const REPLAY_BATCH_SIZE = 25;
const SHUTDOWN_SETTLEMENT_CONCURRENCY = 4;
const SHUTDOWN_SETTLEMENT_ATTEMPT_MS = 1_000;
const SHUTDOWN_JOURNAL_SWEEP_MS = 100;

class ConflictingMeasurement extends Error {}

export class VoiceQuotaJournal {
  private path?: string;
  private resolvingPath?: Promise<string>;
  private readonly unjournaled = new Map<string, number>();
  private readonly active = new Set<string>();
  private readonly ownedMeasurements = new Set<string>();
  private readonly settlements = new Map<string, { minutes: number; done: Promise<void> }>();
  private replaying?: Promise<void>;
  private replayRequested = false;
  private readonly settledStarts = new Set<string>();
  private closing = false;

  constructor(
    private readonly store: Pick<
      AdminAdapter,
      'commitQuotaUsage' | 'recoverVoiceQuotaStart' | 'getVoiceQuotaReservation'
    >,
    private readonly applicationId: string,
    private readonly databaseId: string | (() => Promise<string>),
    private readonly directory = process.env.SILO_VOICE_QUOTA_DIRECTORY ??
      join(homedir(), '.local', 'state', 'silo', 'voice-quota'),
    private readonly replayScope?: ScopedQuotaJournalReplay
  ) {
    if (typeof databaseId === 'string') this.path = this.pathFor(databaseId);
  }

  private pathFor(databaseId: string): string {
    const namespace = createHash('sha256')
      .update(JSON.stringify([this.applicationId, databaseId]))
      .digest('hex');
    return join(this.directory, `${namespace}.sqlite`);
  }

  private open(waitForWriter = true): Database {
    const path = this.path;
    if (!path) throw new Error('Voice quota database identity is unavailable');
    const db = openLocalQuotaJournal(path, waitForWriter);
    try {
      db.exec(`
        CREATE TABLE IF NOT EXISTS pending (
          reservation_key TEXT PRIMARY KEY NOT NULL,
          minutes INTEGER NOT NULL CHECK (minutes > 0),
          retry_at INTEGER NOT NULL DEFAULT 0
        )
      `);
      db.exec(`
        CREATE TABLE IF NOT EXISTS voice_starts (
          reservation_key TEXT PRIMARY KEY NOT NULL,
          fallback_minutes INTEGER NOT NULL DEFAULT 0,
          recover_at INTEGER NOT NULL DEFAULT 0,
          recovering INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS unsettled (
          reservation_key TEXT PRIMARY KEY NOT NULL,
          minutes INTEGER NOT NULL CHECK (minutes > 0),
          reservation_status TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS unsettled_starts (
          reservation_key TEXT PRIMARY KEY NOT NULL,
          fallback_minutes INTEGER NOT NULL CHECK (fallback_minutes >= 0),
          reservation_status TEXT NOT NULL
        );
      `);
      const needsRecoveryFence = () =>
        db
          .query<{ name: string }, []>('PRAGMA table_info(voice_starts)')
          .all()
          .every(column => column.name !== 'recovering');
      if (needsRecoveryFence()) {
        db.transaction(() => {
          if (needsRecoveryFence()) {
            db.exec('ALTER TABLE voice_starts ADD COLUMN recovering INTEGER NOT NULL DEFAULT 0');
          }
        }).immediate();
      }
      return db;
    } catch (error) {
      db.close();
      throw error;
    }
  }

  private async resolvePath(): Promise<string> {
    if (this.path) return this.path;
    const lookup = (this.resolvingPath ??= Promise.resolve()
      .then(() => (typeof this.databaseId === 'function' ? this.databaseId() : this.databaseId))
      .then(databaseId => (this.path = this.pathFor(databaseId))));
    try {
      return await lookup;
    } finally {
      if (this.resolvingPath === lookup) this.resolvingPath = undefined;
    }
  }

  async assertReady(): Promise<void> {
    await this.resolvePath();
    this.open().close();
  }

  begin(key: string): void {
    const db = this.open();
    try {
      const result = db.run(
        `INSERT INTO voice_starts (reservation_key)
         SELECT ?1 WHERE NOT EXISTS (SELECT 1 FROM pending WHERE reservation_key = ?1)
           AND NOT EXISTS (SELECT 1 FROM unsettled WHERE reservation_key = ?1)`,
        [key]
      );
      if (result.changes !== 1) throw new Error('Voice quota already has a terminal measurement');
      this.active.add(key);
    } finally {
      db.close();
    }
  }

  authorize(key: string, reservedMinutes: number): void {
    if (!this.active.has(key)) throw new Error('Voice quota start is no longer active');
    const db = this.open();
    try {
      const result = db.run(
        `UPDATE voice_starts SET fallback_minutes = ?, recover_at = ?
         WHERE reservation_key = ? AND recovering = 0`,
        [reservedMinutes, Date.now() + reservedMinutes * 60_000 + RETRY_INTERVAL_MS, key]
      );
      if (result.changes !== 1) throw new Error('Voice quota start is missing or in recovery');
    } finally {
      db.close();
    }
  }

  cancel(key: string): void {
    this.active.delete(key);
  }

  record(reservationKey: string, minutes: number, waitForWriter = true): boolean {
    const retained = this.unjournaled.get(reservationKey);
    if (retained !== undefined && retained !== minutes) {
      throw new ConflictingMeasurement('Conflicting terminal voice quota amount');
    }
    if (this.active.delete(reservationKey)) this.ownedMeasurements.add(reservationKey);
    this.unjournaled.set(reservationKey, minutes);
    try {
      this.write(reservationKey, minutes, waitForWriter);
      this.unjournaled.delete(reservationKey);
      this.ownedMeasurements.delete(reservationKey);
      return false;
    } catch (error) {
      if (error instanceof ConflictingMeasurement) {
        this.unjournaled.delete(reservationKey);
        this.ownedMeasurements.delete(reservationKey);
        throw error;
      }
      if (retained === undefined) {
        logger.warn('Voice quota measurement is waiting for journal storage', {
          errorType: error instanceof Error ? error.name : 'unknown'
        });
      }
      return isRetryableQuotaJournalError(error);
    }
  }

  private write(reservationKey: string, minutes: number, waitForWriter: boolean): void {
    const db = this.open(waitForWriter);
    try {
      db.transaction(() => {
        const stored = db
          .query<{ minutes: number }, [string, number]>(
            `
        INSERT INTO pending (reservation_key, minutes)
        SELECT ?1, ?2 WHERE NOT EXISTS (SELECT 1 FROM unsettled WHERE reservation_key = ?1)
        ON CONFLICT (reservation_key) DO UPDATE SET minutes = pending.minutes
        RETURNING minutes
      `
          )
          .get(reservationKey, minutes);
        if (stored?.minutes !== minutes) {
          throw new ConflictingMeasurement('Conflicting terminal voice quota amount');
        }
        db.run('DELETE FROM voice_starts WHERE reservation_key = ?', [reservationKey]);
      })();
    } finally {
      db.close();
    }
  }

  private async commit(key: string, minutes: number, totalTimeoutMs?: number): Promise<void> {
    const existing = this.settlements.get(key);
    if (existing) {
      if (existing.minutes !== minutes)
        throw new ConflictingMeasurement('Conflicting voice settlement');
      return existing.done;
    }
    const done = this.commitMeasurement(key, minutes, totalTimeoutMs).finally(() =>
      this.settlements.delete(key)
    );
    this.settlements.set(key, { minutes, done });
    return done;
  }

  private async commitMeasurement(
    key: string,
    minutes: number,
    totalTimeoutMs?: number
  ): Promise<void> {
    const result =
      totalTimeoutMs === undefined
        ? await this.store.commitQuotaUsage(key, minutes, COMMIT_TIMEOUT_MS)
        : await this.store.commitQuotaUsage(key, minutes, COMMIT_TIMEOUT_MS, totalTimeoutMs);
    if (
      result.idempotencyKey !== key ||
      result.status !== 'committed' ||
      result.actualAmount !== minutes
    ) {
      throw new Error('Unexpected voice quota settlement result');
    }
  }

  start(signal: AbortSignal): void {
    if (signal.aborted) return;
    void this.flush();
    const timer = setInterval(() => void this.flush(), RETRY_INTERVAL_MS);
    timer.unref();
    signal.addEventListener('abort', () => clearInterval(timer), { once: true });
  }

  flush(now = Date.now()): Promise<void> {
    if (this.closing) return Promise.resolve();
    if (this.replaying) {
      this.replayRequested = true;
      return this.replaying;
    }
    const replay = async () => {
      try {
        do {
          this.replayRequested = false;
          await this.replay(now);
          now = Date.now();
        } while (this.replayRequested && !this.closing);
      } finally {
        this.replaying = undefined;
      }
    };
    return (this.replaying = replay());
  }

  async drainOnShutdown(
    signal: AbortSignal,
    deadlineMs = performance.now() + COMMIT_TIMEOUT_MS
  ): Promise<void> {
    this.closing = true;
    // Synchronous journal writes can delay the abort timer. Reserve most of
    // the shutdown window for PostgreSQL before retrying the journal again.
    const now = performance.now();
    const initialSweepMs = Math.min(SHUTDOWN_JOURNAL_SWEEP_MS, (deadlineMs - now) / 10);
    this.retryJournalWrites(signal, now + initialSweepMs);
    const batch = [...this.unjournaled].filter(([key]) => this.ownedMeasurements.has(key));
    const concurrency = Math.min(SHUTDOWN_SETTLEMENT_CONCURRENCY, batch.length);
    let next = 0;
    const worker = async () => {
      while (!signal.aborted && next < batch.length) {
        const remainingMs = deadlineMs - performance.now();
        if (remainingMs <= 0) break;
        const waves = Math.ceil((batch.length - next) / concurrency);
        const attemptMs = Math.min(
          SHUTDOWN_SETTLEMENT_ATTEMPT_MS,
          Math.max(1, Math.floor(remainingMs / (waves + 1)))
        );
        const [key, minutes] = batch[next++]!;
        await this.settleUnjournaled(key, minutes, attemptMs);
      }
    };
    await Promise.all(Array.from({ length: concurrency }, worker));
    while (this.retryJournalWrites(signal, deadlineMs)) {
      const remainingMs = deadlineMs - performance.now();
      if (signal.aborted || remainingMs <= 0) break;
      await Bun.sleep(Math.min(5, remainingMs));
    }
    if (!signal.aborted) this.cleanSettledStarts(deadlineMs);
    if (this.unjournaled.size) {
      logger.warn('Voice measurements still require recovery after shutdown', {
        pending: this.unjournaled.size
      });
    }
  }

  private retryJournalWrites(signal: AbortSignal, deadlineMs: number): boolean {
    let retry = false;
    for (const [key, minutes] of this.unjournaled) {
      if (signal.aborted || performance.now() >= deadlineMs) return false;
      if (this.retryJournalWrite(key, minutes)) retry = true;
    }
    return retry;
  }

  private retryJournalWrite(key: string, minutes: number): boolean {
    if (this.unjournaled.get(key) !== minutes) return false;
    try {
      return this.record(key, minutes, false);
    } catch (error) {
      logger.warn('Voice quota measurement conflicts with journal storage', {
        errorType: error instanceof Error ? error.name : 'unknown'
      });
      return false;
    }
  }

  private async flushUnjournaled(): Promise<void> {
    for (const [key, minutes] of [...this.unjournaled].slice(0, REPLAY_BATCH_SIZE)) {
      if (this.closing) return;
      await this.settleUnjournaled(key, minutes);
    }
  }

  private async settleUnjournaled(key: string, minutes: number, attemptMs?: number): Promise<void> {
    if (this.unjournaled.get(key) !== minutes) return;
    try {
      if (attemptMs === undefined) this.record(key, minutes);
      // A measurement owned by this runtime can settle directly if SQLite is unavailable.
      if (this.unjournaled.has(key) && this.ownedMeasurements.has(key)) {
        if (attemptMs === undefined) {
          await this.commit(key, minutes);
        } else {
          const expired = Promise.withResolvers<never>();
          // A periodic settlement may already own this key. Limit the wait
          // without starting another commit or delaying later measurements.
          const timer = setTimeout(
            () => expired.reject(new Error('Voice settlement timed out')),
            attemptMs
          );
          try {
            await Promise.race([this.commit(key, minutes, attemptMs), expired.promise]);
          } finally {
            clearTimeout(timer);
          }
        }
        this.unjournaled.delete(key);
        this.ownedMeasurements.delete(key);
        this.settledStarts.add(key);
      }
    } catch (error) {
      if (this.unjournaled.delete(key)) this.unjournaled.set(key, minutes);
      logger.warn('Unjournaled voice quota remains pending', {
        errorType: error instanceof Error ? error.name : 'unknown'
      });
    }
  }

  private cleanSettledStarts(deadlineMs = Infinity): void {
    if (!this.settledStarts.size || performance.now() >= deadlineMs) return;
    let db: Database | undefined;
    try {
      db = this.open(false);
      for (const key of this.settledStarts) {
        if (performance.now() >= deadlineMs) break;
        db.run('DELETE FROM voice_starts WHERE reservation_key = ?', [key]);
        this.settledStarts.delete(key);
      }
    } catch {
      // The exact database receipt already exists. Retry journal cleanup later.
    } finally {
      db?.close();
    }
  }

  private async replay(now: number): Promise<void> {
    let db: Database | undefined;
    try {
      const path = await this.resolvePath();
      if (!this.unjournaled.size && !this.settledStarts.size && !existsSync(path)) return;
      await this.flushUnjournaled();
      if (!this.closing) this.cleanSettledStarts();
      if (this.closing || !existsSync(path)) return;
      const journal = this.open();
      db = journal;
      const pendingRows = journal.query<
        { reservation_key: string; minutes: number },
        [number, string | null, number]
      >(
        `
        SELECT reservation_key, minutes FROM pending WHERE retry_at <= ?1
        ${this.replayScope ? 'AND reservation_key > ?2 ORDER BY reservation_key' : 'ORDER BY retry_at, rowid'}
        LIMIT ?3
      `
      );
      const pending = this.replayScope
        ? await this.replayScope.page(
            'voice-measurements',
            (cursor, limit) => pendingRows.all(now, cursor, limit),
            row => row.reservation_key,
            REPLAY_BATCH_SIZE
          )
        : pendingRows.all(now, null, REPLAY_BATCH_SIZE);
      for (const { reservation_key: key, minutes } of pending) {
        if (this.closing) return;
        try {
          let unsettledStatus: string | undefined;
          try {
            await this.commit(key, minutes);
          } catch (error) {
            if (this.closing) return;
            const reservation = await this.store.getVoiceQuotaReservation(key);
            // Missing and out-of-scope reservations are indistinguishable to
            // a scoped login. Keep the measurement eligible for replay.
            if (!reservation || reservation.status === 'attempted') throw error;
            if (reservation.status !== 'committed' || reservation.actualAmount !== minutes) {
              unsettledStatus = reservation.status;
            }
          }
          journal.transaction(() => {
            if (unsettledStatus) {
              journal.run(
                `INSERT INTO unsettled (reservation_key, minutes, reservation_status)
                 VALUES (?, ?, ?) ON CONFLICT (reservation_key) DO NOTHING`,
                [key, minutes, unsettledStatus]
              );
            }
            journal.run('DELETE FROM pending WHERE reservation_key = ? AND minutes = ?', [
              key,
              minutes
            ]);
          })();
          if (unsettledStatus) {
            logger.warn('Measured voice quota recorded as unsettled', {
              reservationStatus: unsettledStatus
            });
          }
        } catch (error) {
          db.run('UPDATE pending SET retry_at = ? WHERE reservation_key = ?', [
            Date.now() + RETRY_INTERVAL_MS,
            key
          ]);
          logger.warn('Measured voice quota remains queued', {
            errorType: error instanceof Error ? error.name : 'unknown'
          });
        }
      }
      if (this.closing) return;
      const protectedKeys = JSON.stringify([...this.active, ...this.unjournaled.keys()]);
      const abandonedRows = db.query<
        { reservation_key: string; fallback_minutes: number },
        [number, string, string | null, number]
      >(
        `SELECT reservation_key, fallback_minutes FROM voice_starts
           WHERE recover_at <= ?1
             AND reservation_key NOT IN (SELECT value FROM json_each(?2))
           ${this.replayScope ? 'AND reservation_key > ?3 ORDER BY reservation_key' : 'ORDER BY recover_at, rowid'}
           LIMIT ?4`
      );
      const abandoned = this.replayScope
        ? await this.replayScope.page(
            'voice-starts',
            (cursor, limit) => abandonedRows.all(now, protectedKeys, cursor, limit),
            row => row.reservation_key,
            REPLAY_BATCH_SIZE
          )
        : abandonedRows.all(now, protectedKeys, null, REPLAY_BATCH_SIZE);
      for (const { reservation_key: key, fallback_minutes: minutes } of abandoned) {
        if (this.closing) return;
        // Claim the same eligible journal row before releasing database quota.
        // Another runtime may have authorized dispatch since the batch read.
        const claim = db.run(
          `UPDATE voice_starts SET recovering = 1, recover_at = ?
           WHERE reservation_key = ? AND fallback_minutes = ? AND recover_at <= ?`,
          [Date.now() + RETRY_INTERVAL_MS, key, minutes, now]
        );
        if (claim.changes !== 1) continue;
        try {
          if (await this.store.recoverVoiceQuotaStart(key, minutes)) {
            db.run('DELETE FROM voice_starts WHERE reservation_key = ?', [key]);
            continue;
          }
        } catch {
          // Keep the start available after transient failures or loss of reservation access.
        }
        logger.warn('Unconfirmed voice quota start remains queued for recovery');
      }
    } catch (error) {
      const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
      logger.error(
        this.path
          ? 'Voice quota journal replay failed'
          : 'Voice quota database identity could not be loaded',
        {
          errorType: error instanceof Error ? error.name : 'unknown',
          errorCode: typeof code === 'string' && /^[A-Z0-9_]{2,32}$/.test(code) ? code : undefined
        }
      );
    } finally {
      db?.close();
    }
  }

  retryDeferredPersistenceOnLeaseLoss(deadlineMs: number): void {
    retryQuotaJournalWrites(deadlineMs, () => {
      let retry = false;
      for (const [key, minutes] of this.unjournaled) {
        if (performance.now() >= deadlineMs) break;
        if (this.ownedMeasurements.has(key) && this.retryJournalWrite(key, minutes)) retry = true;
      }
      return retry;
    });
  }

  finishOnLeaseLoss(settle: (measurements: [string, number][]) => void): void {
    const measurements = [...this.unjournaled].filter(([key]) => this.ownedMeasurements.has(key));
    if (measurements.length) settle(measurements);
  }
}

export function settleVoiceQuotaOnLeaseLoss(
  config: Pick<
    ClientConfig,
    'connectionString' | 'host' | 'port' | 'user' | 'password' | 'database' | 'ssl' | 'options'
  >,
  measurements: [string, number][],
  providerOutcomes: TerminalQuotaOutcome[] = [],
  retryPersistence?: (deadlineMs: number) => void,
  guildId?: string
): void {
  if (!measurements.length && !providerOutcomes.length) return;
  const deadlineMs = performance.now() + COMMIT_TIMEOUT_MS;
  const journalWindowMs = retryPersistence ? SHUTDOWN_JOURNAL_SWEEP_MS : 0;
  const settlementWindowMs = COMMIT_TIMEOUT_MS - journalWindowMs;
  try {
    // Keep the bot event loop stopped until exit. The child can only settle quota.
    const driver = createRequire(import.meta.url).resolve('pg');
    const worker = `
    import pg from ${JSON.stringify(driver)};
    const { config, measurements, providerOutcomes, guildId } = await Bun.stdin.json();
    const voiceOutcomes = measurements.map(([key, minutes]) => ({
      kind: 'voice', key, actual_amount: minutes
    }));
    const concurrency = ${SHUTDOWN_SETTLEMENT_CONCURRENCY};
    const shared = voiceOutcomes.length > 0 && providerOutcomes.length > 0;
    // Give each active lane a share of the pool, then lend slots it cannot use.
    const voiceSlots = shared
      ? Math.min(voiceOutcomes.length, Math.max(Math.floor(concurrency / 2), concurrency - providerOutcomes.length))
      : concurrency;
    const providerSlots = shared ? concurrency - voiceSlots : concurrency;
    const runLane = async (outcomes, slots) => {
      if (!outcomes.length) return;
      // Connection setup and query execution share one budget per key.
      const waves = Math.ceil(outcomes.length / slots);
      const attemptMs = Math.min(
        ${SHUTDOWN_SETTLEMENT_ATTEMPT_MS},
        Math.max(1, Math.floor((${settlementWindowMs} - 1_000) / waves) - 1)
      );
      const pool = new pg.Pool({ ...config, max: slots, connectionTimeoutMillis: attemptMs });
      pool.on('error', () => {});
      let next = 0;
      const worker = async () => {
        while (next < outcomes.length) {
          const outcome = outcomes[next++];
          const deadline = performance.now() + attemptMs;
          let client;
          let failed = true;
          try {
            client = await pool.connect();
            const query = async (text, values) => {
              const remaining = Math.floor(deadline - performance.now());
              if (remaining <= 0) throw new Error('Quota settlement timed out');
              return client.query({ text, values, query_timeout: remaining });
            };
            if (guildId) {
              const scope = await query(
                'SELECT 1 FROM public.quota_usage_reservations WHERE idempotency_key = $1 AND guild_id = $2',
                [outcome.key, guildId]
              );
              if (scope.rowCount !== 1) continue;
            }
            if (outcome.kind === 'rejected') {
              const result = await query(
                'SELECT status FROM public.release_rejected_image_quota_usage($1, $2, $3, $4, $5, $6)',
                [outcome.key, outcome.guild, outcome.user, outcome.status, 'model_not_found', outcome.request_id]
              );
              if (result.rows[0]?.status !== 'released')
                throw new Error('Image rejection settlement did not confirm release');
            } else if (outcome.kind === 'unstarted') {
              const result = await query(
                'SELECT public.recover_unstarted_provider_quota($1) AS recovered',
                [outcome.key]
              );
              if (result.rows[0]?.recovered !== true)
                throw new Error('Unstarted provider quota did not confirm release');
            } else {
              const amount = outcome.actual_amount;
              if (outcome.kind === 'actual') {
                const recorded = await query(
                  'SELECT public.record_quota_usage_actual($1, $2) AS actual_amount',
                  [outcome.key, amount]
                );
                if (recorded.rows[0]?.actual_amount !== amount)
                  throw new Error('Provider quota did not record the measurement');
              }
              const result = await query(
                'SELECT status, actual_amount FROM public.commit_quota_usage($1, $2)',
                [outcome.key, amount]
              );
              if (result.rows[0]?.status !== 'committed' || result.rows[0]?.actual_amount !== amount)
                throw new Error('Quota settlement did not match the measurement');
            }
            failed = false;
          } catch {
            process.exitCode = 1;
          } finally {
            client?.release(failed);
          }
        }
      };
      try {
        await Promise.all(Array.from({ length: Math.min(slots, outcomes.length) }, worker));
      } finally { await pool.end(); }
    };
    await Promise.all([
      runLane(voiceOutcomes, voiceSlots),
      runLane(providerOutcomes, providerSlots)
    ]);
    `;
    const remainingMs = Math.floor(deadlineMs - journalWindowMs - performance.now());
    if (remainingMs <= 0) return;
    const result = Bun.spawnSync([process.execPath, '--no-env-file', '-e', worker], {
      stdin: Buffer.from(JSON.stringify({ config, measurements, providerOutcomes, guildId })),
      stdout: 'ignore',
      stderr: 'ignore',
      timeout: remainingMs,
      env: {
        PATH: process.env.PATH,
        SSL_CERT_FILE: process.env.SSL_CERT_FILE,
        SSL_CERT_DIR: process.env.SSL_CERT_DIR,
        NODE_EXTRA_CA_CERTS: process.env.NODE_EXTRA_CA_CERTS,
        NODE_USE_SYSTEM_CA: process.env.NODE_USE_SYSTEM_CA
      }
    });
    if (!result.success) logger.error('Quota settlement on lease loss could not be confirmed');
  } finally {
    // Exact database settlement is idempotent if a recovered disk holds the
    // same terminal outcome. Keep it available when that settlement failed.
    retryPersistence?.(deadlineMs);
  }
}
