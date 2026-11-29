import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { logger } from '@silo/core';
import type { AdminAdapter } from '../database/admin-adapter';
import { openLocalQuotaJournal } from '../database/local-quota-journal';
import type { ImageModelRejectionEvidence } from '../providers/image-rejection';

const REPLAY_INTERVAL_MS = 60_000;

type ImageOutcome = 'rejected' | 'actual';
type PendingImageOutcome =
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

export class ImageQuotaJournal {
  private path?: string;
  private replaying = false;
  private readonly starting = new Set<string>();

  constructor(
    private readonly store: Pick<
      AdminAdapter,
      | 'releaseRejectedImageQuotaUsage'
      | 'recordQuotaUsageActual'
      | 'commitQuotaUsage'
      | 'recoverUnstartedImageQuota'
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
      `);
      return db;
    } catch (error) {
      db.close();
      throw error;
    }
  }

  beginStart(key: string): void {
    if (!this.path) throw new Error('Image quota journal was not prepared');
    const db = openLocalQuotaJournal(this.path);
    try {
      db.run('INSERT INTO starts (key) VALUES (?)', [key]);
      this.starting.add(key);
    } finally {
      db.close();
    }
  }

  authorizeStart(key: string): void {
    if (!this.path || !this.starting.has(key)) throw new Error('Image quota start is missing');
    const db = openLocalQuotaJournal(this.path);
    try {
      if (db.run('DELETE FROM starts WHERE key = ? AND recovering = 0', [key]).changes !== 1) {
        throw new Error('Image quota start is missing');
      }
      this.starting.delete(key);
    } finally {
      db.close();
    }
  }

  cancelStart(key: string): void {
    this.starting.delete(key);
    void this.flush();
  }

  recordRejected(
    key: string,
    guild: string,
    user: string,
    evidence: ImageModelRejectionEvidence
  ): void {
    if (!this.path) throw new Error('Image quota journal was not prepared');
    const db = openLocalQuotaJournal(this.path);
    try {
      db.run(
        `INSERT INTO rejections (key, guild, user, status, request_id) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (key) DO NOTHING`,
        [key, guild, user, evidence.status, evidence.requestId]
      );
    } finally {
      db.close();
    }
  }

  recordActual(key: string, actualAmount: number): void {
    if (!this.path) throw new Error('Image quota journal was not prepared');
    const db = openLocalQuotaJournal(this.path);
    try {
      db.run(
        'INSERT INTO measurements (key, actual_amount) VALUES (?, ?) ON CONFLICT (key) DO NOTHING',
        [key, actualAmount]
      );
    } finally {
      db.close();
    }
  }

  acknowledge(key: string, outcome: ImageOutcome): void {
    if (!this.path || !existsSync(this.path)) return;
    const db = openLocalQuotaJournal(this.path);
    try {
      db.run(deleteOutcome[outcome], [key]);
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
      if (!existsSync(path)) return;
      const db = this.open(path);
      try {
        const pending = db
          .query<PendingImageOutcome, [number]>(
            `SELECT 'rejected' AS kind, key, guild, user, status, request_id,
                    NULL AS actual_amount, retry_at, rowid AS entry_order
               FROM rejections WHERE retry_at <= ?1
             UNION ALL
             SELECT 'actual' AS kind, key, NULL, NULL, NULL, NULL, actual_amount, retry_at, rowid
               FROM measurements WHERE retry_at <= ?1
             UNION ALL
             SELECT 'unstarted' AS kind, key, NULL, NULL, NULL, NULL, NULL, retry_at, rowid
               FROM starts WHERE retry_at <= ?1
             ORDER BY retry_at, entry_order, kind LIMIT 25`
          )
          .all(now)
          // Exclude in-flight starts before any awaited settlement can authorize them.
          .filter(row => row.kind !== 'unstarted' || !this.starting.has(row.key));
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
            logger.warn('Image quota outcome remains queued for settlement', { outcome: row.kind });
          }
        }
      } finally {
        db.close();
      }
    } catch {
      logger.warn('Image quota journal could not replay');
    } finally {
      this.replaying = false;
    }
  }

  private async settle(row: PendingImageOutcome): Promise<void> {
    if (row.kind === 'unstarted') {
      if (!(await this.store.recoverUnstartedImageQuota(row.key))) {
        throw new Error('Unconfirmed recovery of an unstarted image reservation');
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
