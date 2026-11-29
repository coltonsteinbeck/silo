import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { logger } from '@silo/core';
import type { AdminAdapter } from '../database/admin-adapter';
import { openLocalQuotaJournal } from '../database/local-quota-journal';
import type { ImageModelRejectionEvidence } from '../providers/image-rejection';

const REPLAY_INTERVAL_MS = 60_000;
const REPLAY_BATCH_SIZE = 25;
const MAX_OUTSTANDING_OUTCOMES = 256;

type ImageOutcome = 'rejected' | 'actual';
type PendingQuotaOutcome =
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
type TerminalQuotaOutcome = Exclude<PendingQuotaOutcome, { kind: 'unstarted' }>;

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
  private replaying = false;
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
    >,
    private readonly applicationId: string,
    private readonly databaseId: () => Promise<string>,
    private readonly directory = process.env.SILO_VOICE_QUOTA_DIRECTORY ??
      join(homedir(), '.local', 'state', 'silo', 'voice-quota')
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

  private open(path: string) {
    const db = openLocalQuotaJournal(path);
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
          key TEXT PRIMARY KEY, authorized_at INTEGER NOT NULL
        );
      `);
      return db;
    } catch (error) {
      db.close();
      throw error;
    }
  }

  beginStart(key: string): void {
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
    void this.flush();
  }

  finish(key: string): void {
    this.inFlight.delete(key);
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

  private record(row: TerminalQuotaOutcome): void {
    try {
      this.persist(row);
    } catch (error) {
      // Admission reserves room for each in-flight call's terminal outcome.
      if (this.inFlight.has(row.key) || this.deferred.size < MAX_OUTSTANDING_OUTCOMES) {
        this.deferred.set(row.key, row);
      }
      throw error;
    }
  }

  private persist(row: TerminalQuotaOutcome): void {
    if (!this.path) throw new Error('Provider quota journal was not prepared');
    const db = openLocalQuotaJournal(this.path);
    try {
      db.transaction(() => {
        if (row.kind === 'actual') {
          db.run(
            'INSERT INTO measurements (key, actual_amount) VALUES (?, ?) ON CONFLICT (key) DO NOTHING',
            [row.key, row.actual_amount]
          );
        } else {
          db.run(
            `INSERT INTO rejections (key, guild, user, status, request_id) VALUES (?, ?, ?, ?, ?)
             ON CONFLICT (key) DO NOTHING`,
            [row.key, row.guild, row.user, row.status, row.request_id]
          );
        }
        db.run('DELETE FROM authorized_starts WHERE key = ?', [row.key]);
      })();
    } finally {
      db.close();
    }
  }

  acknowledge(key: string, outcome: ImageOutcome): void {
    if (this.deferred.get(key)?.kind === outcome) this.deferred.delete(key);
    if (!this.path || !existsSync(this.path)) return;
    const db = openLocalQuotaJournal(this.path);
    try {
      db.transaction(() => {
        db.run(deleteOutcome[outcome], [key]);
        db.run('DELETE FROM authorized_starts WHERE key = ?', [key]);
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

  async flush(now = Date.now()): Promise<void> {
    if (this.replaying) return;
    this.replaying = true;
    try {
      const path = await this.resolvePath();
      await this.flushDeferred();
      if (!existsSync(path)) return;
      const db = this.open(path);
      try {
        const pending = db
          .query<PendingQuotaOutcome, [number, string]>(
            `SELECT 'rejected' AS kind, key, guild, user, status, request_id,
                    NULL AS actual_amount, retry_at, rowid AS entry_order
               FROM rejections WHERE retry_at <= ?1
             UNION ALL
             SELECT 'actual' AS kind, key, NULL, NULL, NULL, NULL, actual_amount, retry_at, rowid
               FROM measurements WHERE retry_at <= ?1
             UNION ALL
             SELECT 'unstarted' AS kind, key, NULL, NULL, NULL, NULL, NULL, retry_at, rowid
               FROM starts WHERE retry_at <= ?1
                 AND key NOT IN (SELECT value FROM json_each(?2))
             ORDER BY retry_at, entry_order, kind LIMIT ${REPLAY_BATCH_SIZE}`
          )
          .all(now, JSON.stringify([...this.starting]));
        for (const row of pending) {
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
            db.run(retryOutcome[row.kind], [Date.now() + REPLAY_INTERVAL_MS, row.key]);
            logger.warn('Provider quota outcome remains queued for settlement', {
              outcome: row.kind
            });
          }
        }
      } finally {
        db.close();
      }
    } catch {
      logger.warn('Provider quota journal could not replay');
    } finally {
      this.replaying = false;
    }
  }

  private async flushDeferred(): Promise<void> {
    for (const [key, row] of [...this.deferred.entries()].slice(0, REPLAY_BATCH_SIZE)) {
      if (this.deferred.get(key) !== row) continue;
      try {
        try {
          this.persist(row);
        } catch {
          await this.settle(row);
          this.acknowledge(key, row.kind);
        }
        if (this.deferred.get(key) === row) this.deferred.delete(key);
      } catch {
        if (this.deferred.get(key) === row) {
          this.deferred.delete(key);
          this.deferred.set(key, row);
        }
      }
    }
  }

  private async settle(row: PendingQuotaOutcome): Promise<void> {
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
